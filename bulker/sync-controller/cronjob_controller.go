package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/hjson/hjson-go/v4"
	"github.com/jitsucom/bulker/jitsubase/appbase"
	"github.com/jitsucom/bulker/jitsubase/logging"
	"github.com/jitsucom/bulker/jitsubase/safego"
	"github.com/jitsucom/bulker/jitsubase/utils"
	batchv1 "k8s.io/api/batch/v1"
	v1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/utils/ptr"
)

// Labels syncctl uses to identify resources it owns. The reconciler treats
// any CronJob carrying labelManagedBy=managedByValue as authoritative — it
// will create / update / delete to converge them with the polled SyncsData.
const (
	labelSyncID      = "jitsu.com/sync-id"
	labelWorkspaceID = "jitsu.com/workspace-id"
	labelManagedBy   = "jitsu.com/managed-by"
	labelAppName     = "app"
	managedByValue   = "syncctl"
	cronJobAppValue  = "sync-cron"

	// cronTemplateRevision is a manual force-lever: bumping it changes every
	// CronJob's config hash and forces a one-shot re-patch on the next
	// reconcile. configHash now hashes the fully-rendered Pod template, so
	// genuine structural/config changes propagate on their own — this lever is
	// only for cases the rendered template can't express, or to force a
	// re-patch deliberately. It can also be overridden at runtime without a
	// rebuild via SYNCCTL_CRON_TEMPLATE_REVISION (Config.CronTemplateRevision).
	cronTemplateRevision = 7
)

// k8sName converts a sync ID into an RFC 1123 subdomain segment safe for use
// as a CronJob/Secret metadata.name. Console-side IDs come from juava's
// randomId() (alphabet `0-9a-zA-Z`) and may contain uppercase letters, which
// K8s rejects. We lowercase and replace any other rune with `-`. Original ID
// is preserved on the `jitsu.com/sync-id` label, which is the source of truth
// for reconcile lookups.
func k8sName(syncID string) string {
	var b strings.Builder
	b.Grow(len(syncID))
	for _, r := range syncID {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9', r == '-':
			b.WriteRune(r)
		case r >= 'A' && r <= 'Z':
			b.WriteRune(r + ('a' - 'A'))
		default:
			b.WriteRune('-')
		}
	}
	return strings.Trim(b.String(), "-")
}

func cronJobName(syncID string) string    { return "sync-" + k8sName(syncID) }
func cronSecretName(syncID string) string { return "sync-" + k8sName(syncID) + "-cfg" }

// CronJobController watches a SyncsRepository and reconciles k8s CronJobs +
// per-CronJob Secrets in syncctl's namespace.
type CronJobController struct {
	appbase.Service
	config    *Config
	clientset kubernetes.Interface
	reverse   bool
	repo      appbase.Repository[SyncsData]
	jobRunner *JobRunner
	closed    chan struct{}
}

func NewReverseCronJobController(ctx *Context) *CronJobController {
	c := NewCronJobController(ctx)
	c.repo = ctx.reverseRepo
	c.reverse = true
	return c
}
func (c *CronJobController) resourceName(id string) string {
	if c.reverse {
		return reverseResourceName(id)
	}
	return cronJobName(id)
}
func (c *CronJobController) secretName(id string) string {
	if c.reverse {
		return reverseResourceName(id) + "-cfg"
	}
	return cronSecretName(id)
}
func (c *CronJobController) kind() string {
	if c.reverse {
		return "reverse"
	}
	return "connector"
}
func (c *CronJobController) selector() string {
	selector := fmt.Sprintf("%s=%s", labelManagedBy, managedByValue)
	if c.reverse {
		return selector + "," + labelSyncKind + "=reverse"
	}
	return selector + "," + labelSyncKind + "!=reverse"
}

func NewCronJobController(ctx *Context) *CronJobController {
	return &CronJobController{
		Service:   appbase.NewServiceBase("cronjob-controller"),
		config:    ctx.config,
		clientset: ctx.jobRunner.clientset,
		repo:      ctx.syncsRepo,
		jobRunner: ctx.jobRunner,
		closed:    make(chan struct{}),
	}
}

// Start spins up the reconcile loop. Blocks until the repo is initially
// loaded, then reconciles on every change notification.
func (c *CronJobController) Start() {
	safego.Run(func() {
		c.Infof("CronJob controller started")
		// Wait for first repository load before reconciling — avoids
		// deleting all CronJobs because we briefly saw an empty SyncsData.
		for !c.repo.Loaded() {
			select {
			case <-time.After(2 * time.Second):
			case <-c.closed:
				return
			}
		}
		c.reconcile()
		// Reconcile on every export change and also periodically: unchanged /syncs polls (304) send no change
		// notification, so without the ticker a failed CronJob create or delete (for instance a schedule that a
		// connector policy now refuses) would not be retried until the export changes or syncctl restarts.
		ticker := time.NewTicker(cronReconcileInterval)
		defer ticker.Stop()
		for {
			select {
			case <-c.repo.ChangesChannel():
				c.reconcile()
			case <-ticker.C:
				// Only act on a fresh export. A replica that can no longer reach /syncs keeps its last good data, and a
				// periodic pass from it could recreate a CronJob another replica removed for a deleted sync. A 304
				// counts as a successful poll, so an unchanged export stays fresh.
				if c.exportFresh() {
					c.reconcile()
				} else {
					c.Warnf("skipping periodic reconcile: last successful syncs export poll at %s", c.repo.LastSuccess().UTC().Format(time.RFC3339))
				}
			case <-c.closed:
				c.Infof("CronJob controller closing")
				return
			}
		}
	})
}

func (c *CronJobController) Close() error {
	close(c.closed)
	return nil
}

func (c *CronJobController) reconcile() {
	data := c.repo.GetData()
	if data == nil {
		c.Warnf("reconcile: SyncsData is nil, skipping")
		return
	}

	// Build the desired set: any sync with a non-empty schedule needs a CronJob.
	desired := make(map[string]*SyncEntry, len(data.Syncs))
	for _, s := range data.Syncs {
		if strings.TrimSpace(s.Schedule) == "" {
			continue
		}
		if !c.reverse {
			if refusal, detail := c.config.connectorPolicyRefusal(s.Source.Package, s.Source.Version, s.Source.Credentials, true); refusal != "" {
				// left out of the desired set, so an existing CronJob for it is deleted too
				c.Errorf("sync %s: %s, no CronJob", s.ID, detail)
				continue
			}
		}
		desired[s.ID] = s
	}

	// List currently-managed CronJobs.
	current, err := c.clientset.BatchV1().CronJobs(c.config.KubernetesNamespace).List(context.Background(), metav1.ListOptions{
		LabelSelector: c.selector(),
	})
	if err != nil {
		c.Errorf("failed to list CronJobs: %v", err)
		return
	}

	currentByID := make(map[string]*batchv1.CronJob, len(current.Items))
	for i := range current.Items {
		cj := &current.Items[i]
		syncID := cj.Labels[labelSyncID]
		if syncID == "" {
			continue
		}
		currentByID[syncID] = cj
	}

	created, updated, deleted := 0, 0, 0
	for id, entry := range desired {
		existing := currentByID[id]
		if existing == nil {
			if err := c.createCronJob(entry); err != nil {
				c.Errorf("create CronJob %s: %v", id, err)
				continue
			}
			created++
		} else {
			changed, err := c.updateCronJobIfDrifted(existing, entry)
			if err != nil {
				c.Errorf("update CronJob %s: %v", id, err)
				continue
			}
			if changed {
				updated++
			}
		}
	}
	for id := range currentByID {
		if _, ok := desired[id]; ok {
			continue
		}
		if err := c.deleteCronJob(id); err != nil {
			c.Errorf("delete CronJob %s: %v", id, err)
			continue
		}
		deleted++
	}

	c.Infof("reconcile: desired=%d current=%d created=%d updated=%d deleted=%d",
		len(desired), len(currentByID), created, updated, deleted)
}

// configHash is recorded in an annotation on each CronJob so we can detect
// drift without diffing the whole spec. A change in either the polled
// SyncEntry OR anything syncctl bakes into the rendered Pod produces a
// different hash → reconciler patches the CronJob + Secret.
//
// The hash covers the fully-rendered Pod template (see buildCronPodTemplate),
// so EVERY syncctl-runtime-config input that lands in the CronJob — sidecar
// image, service account, the ClickHouse connection (host/url/db/user/pass/ssl),
// ingest endpoints, node selector, jitter, timeouts, … — is part of the drift
// signal automatically. This is the fix for a whole bug class: previously only
// a hand-picked subset (image, SA) was hashed, so changing e.g. the ClickHouse
// host on syncctl left existing CronJobs silently pointing at the old endpoint
// until each SyncEntry's UpdatedAt happened to bump. Hashing the rendered
// template needs no per-field enumeration to keep in sync.
//
// The SyncEntry fields below are kept explicitly because the source/destination
// config travels in the per-CronJob Secret (not the Pod template), and
// UpdatedAt is the authoritative console-side drift marker — any edit (even
// ones not reflected in the Pod template, e.g. stream selection in Options)
// bumps it and triggers a re-patch.
//
// TmplRev is a manual force-lever (the cronTemplateRevision constant, or the
// SYNCCTL_CRON_TEMPLATE_REVISION runtime override) — bumping either re-patches
// every CronJob on the next reconcile without relying on any other change.
func (c *CronJobController) configHash(entry *SyncEntry) string {
	podTmpl, _ := json.Marshal(c.buildCronPodTemplate(entry))
	b, _ := json.Marshal(struct {
		UpdatedAt   string          `json:"u"`
		Schedule    string          `json:"s"`
		Timezone    string          `json:"tz"`
		SrcPkg      string          `json:"sp"`
		SrcVer      string          `json:"sv"`
		SrcCfg      json.RawMessage `json:"sc"`
		DestCfg     json.RawMessage `json:"dc"`
		Options     json.RawMessage `json:"o"`
		Reverse     *ReverseConfig  `json:"reverse,omitempty"`
		PodTemplate json.RawMessage `json:"pt"`
		TmplRev     int             `json:"tr"`
	}{
		UpdatedAt:   entry.UpdatedAt.UTC().Format(time.RFC3339Nano),
		Schedule:    entry.Schedule,
		Timezone:    entry.Timezone,
		SrcPkg:      entry.Source.Package,
		SrcVer:      entry.Source.Version,
		SrcCfg:      entry.Source.Credentials,
		DestCfg:     entry.Destination,
		Options:     entry.Options,
		Reverse:     entry.Reverse,
		PodTemplate: podTmpl,
		TmplRev:     c.effectiveCronTemplateRevision(),
	})
	return utils.HashStringS(string(b))
}

// effectiveCronTemplateRevision returns the SYNCCTL_CRON_TEMPLATE_REVISION
// runtime override when set to a non-zero value, otherwise the compiled-in
// cronTemplateRevision constant. Changing either flips every CronJob's config
// hash, forcing a one-shot re-patch on the next reconcile — the env path does
// it without a code change + image rebuild.
func (c *CronJobController) effectiveCronTemplateRevision() int {
	if c.config.CronTemplateRevision != 0 {
		return c.config.CronTemplateRevision
	}
	return cronTemplateRevision
}

const annotationConfigHash = "jitsu.com/config-hash"

// cronReconcileInterval bounds how long a failed CronJob create or delete can go unretried when the syncs export
// does not change. reconcile only lists CronJobs and patches those whose config hash differs, so it is cheap.
var cronReconcileInterval = 5 * time.Minute // a var only so tests can shorten it

// exportFresh reports whether the syncs export was polled successfully within three refresh periods.
func (c *CronJobController) exportFresh() bool {
	period := time.Duration(c.config.RepositoryRefreshPeriodSec) * time.Second
	if period <= 0 {
		period = 30 * time.Second
	}
	last := c.repo.LastSuccess()
	return !last.IsZero() && time.Since(last) <= 3*period
}

func (c *CronJobController) createCronJob(entry *SyncEntry) error {
	if err := c.upsertSecret(entry); err != nil {
		return fmt.Errorf("upsert secret: %w", err)
	}
	cj := c.buildCronJob(entry)
	_, err := c.clientset.BatchV1().CronJobs(c.config.KubernetesNamespace).Create(context.Background(), cj, metav1.CreateOptions{})
	if err != nil {
		if errors.IsAlreadyExists(err) {
			// Race with another syncctl instance; treat as success.
			return nil
		}
		return err
	}
	c.Infof("created CronJob %s (sync %s, schedule=%q)", cronJobName(entry.ID), entry.ID, entry.Schedule)
	return nil
}

func (c *CronJobController) updateCronJobIfDrifted(existing *batchv1.CronJob, entry *SyncEntry) (bool, error) {
	desiredHash := c.configHash(entry)
	if existing.Annotations[annotationConfigHash] == desiredHash {
		return false, nil
	}
	if err := c.upsertSecret(entry); err != nil {
		return false, fmt.Errorf("upsert secret: %w", err)
	}
	desired := c.buildCronJob(entry)
	desired.ResourceVersion = existing.ResourceVersion
	_, err := c.clientset.BatchV1().CronJobs(c.config.KubernetesNamespace).Update(context.Background(), desired, metav1.UpdateOptions{})
	if err != nil {
		return false, err
	}
	c.Infof("updated CronJob %s (sync %s, schedule=%q)", cronJobName(entry.ID), entry.ID, entry.Schedule)
	return true, nil
}

func (c *CronJobController) deleteCronJob(syncID string) error {
	name := c.resourceName(syncID)
	policy := metav1.DeletePropagationBackground
	err := c.clientset.BatchV1().CronJobs(c.config.KubernetesNamespace).Delete(context.Background(), name, metav1.DeleteOptions{PropagationPolicy: &policy})
	if err != nil && !errors.IsNotFound(err) {
		return err
	}
	// Best-effort delete of the per-CronJob Secret. Ignore NotFound.
	_ = c.clientset.CoreV1().Secrets(c.config.KubernetesNamespace).Delete(context.Background(), c.secretName(syncID), metav1.DeleteOptions{})
	c.Infof("deleted CronJob %s (sync %s)", name, syncID)
	return nil
}

// upsertSecret creates or updates the per-CronJob Secret holding the source
// config.json + destinationConfig.json that the Pod's containers consume.
// File names match what sync-sidecar's ReadSideCar.loadDestinationConfig
// expects at /config/destinationConfig.json.
func (c *CronJobController) upsertSecret(entry *SyncEntry) error {
	name := c.secretName(entry.ID)
	// /config/serviceConfig.json holds the Jitsu service config wrapper
	// (package, version, authorized, credentials). oauth-refresh init reads
	// cfg["authorized"] and cfg["credentials"] from it, then writes the
	// unwrapped airbyte config to /shared/config.json — that's the file the
	// source connector actually reads via --config. Different name here
	// avoids the impression that this Secret-mounted file is what the source
	// expects directly.
	sourceJSON, err := json.Marshal(entry.Source)
	if err != nil {
		return fmt.Errorf("marshal source config: %w", err)
	}
	data := map[string][]byte{
		"serviceConfig.json":     sourceJSON,
		"destinationConfig.json": entry.Destination,
	}
	if c.reverse {
		payload, err := json.Marshal(entry.Reverse)
		if err != nil {
			return err
		}
		data = map[string][]byte{"reverse.json": payload}
	}
	desired := &v1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: c.config.KubernetesNamespace,
			Labels: map[string]string{
				labelManagedBy:   managedByValue,
				labelSyncKind:    c.kind(),
				labelSyncID:      entry.ID,
				labelWorkspaceID: entry.WorkspaceID,
			},
		},
		Type: v1.SecretTypeOpaque,
		Data: data,
	}
	secrets := c.clientset.CoreV1().Secrets(c.config.KubernetesNamespace)

	_, err = secrets.Create(context.Background(), desired, metav1.CreateOptions{})
	if err == nil {
		return nil
	}
	if !errors.IsAlreadyExists(err) {
		return err
	}
	// Secret already exists — fetch its resourceVersion and Update with it.
	// k8s.io rejects Update without a matching resourceVersion.
	existing, getErr := secrets.Get(context.Background(), name, metav1.GetOptions{})
	if getErr != nil {
		return getErr
	}
	desired.ResourceVersion = existing.ResourceVersion
	_, err = secrets.Update(context.Background(), desired, metav1.UpdateOptions{})
	return err
}

// buildCronJob assembles the full CronJob object for a sync entry. Wraps
// buildCronPodTemplate so reconcile + tests can construct one declaratively.
func (c *CronJobController) buildCronJob(entry *SyncEntry) *batchv1.CronJob {
	startingDeadlineSeconds := int64(60) // skip a missed schedule rather than back-stack it
	successHistory := int32(2)           // keep last + previous so operators can compare runs in the GKE UI
	failureHistory := int32(3)

	jobSpec := batchv1.JobSpec{
		BackoffLimit:          ptr.To(c.config.JobBackoffLimit),
		ActiveDeadlineSeconds: ptr.To(int64(c.config.JobActiveDeadlineSeconds)),
		Template:              c.buildCronPodTemplate(entry),
	}
	if c.reverse {
		jobSpec.BackoffLimit = ptr.To(int32(0))
	}

	return &batchv1.CronJob{
		TypeMeta: metav1.TypeMeta{Kind: "CronJob", APIVersion: "batch/v1"},
		ObjectMeta: metav1.ObjectMeta{
			Name:      c.resourceName(entry.ID),
			Namespace: c.config.KubernetesNamespace,
			Labels: map[string]string{
				labelManagedBy:   managedByValue,
				labelAppName:     cronJobAppValue,
				labelSyncKind:    c.kind(),
				labelSyncID:      entry.ID,
				labelWorkspaceID: entry.WorkspaceID,
			},
			Annotations: map[string]string{
				annotationConfigHash: c.configHash(entry),
			},
		},
		Spec: batchv1.CronJobSpec{
			Schedule:                   entry.Schedule,
			TimeZone:                   ptr.To(entry.Timezone),
			ConcurrencyPolicy:          batchv1.ForbidConcurrent,
			StartingDeadlineSeconds:    &startingDeadlineSeconds,
			SuccessfulJobsHistoryLimit: &successHistory,
			FailedJobsHistoryLimit:     &failureHistory,
			JobTemplate: batchv1.JobTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{
					Labels: map[string]string{
						labelManagedBy:   managedByValue,
						labelAppName:     cronJobAppValue,
						labelSyncKind:    c.kind(),
						labelSyncID:      entry.ID,
						labelWorkspaceID: entry.WorkspaceID,
					},
				},
				Spec: jobSpec,
			},
		},
	}
}

// buildCronPodTemplate builds the autonomous Pod template embedded in each
// CronJob's jobTemplate by delegating to the shared buildSyncPodTemplate.
// Cron-specific bits: Cron=true (enables admission jitter) and the cron
// Secret name (one stable Secret per CronJob, keyed by syncID).
func (c *CronJobController) buildCronPodTemplate(entry *SyncEntry) v1.PodTemplateSpec {
	if c.reverse {
		return buildReversePodTemplate(c.config, entry, c.secretName(entry.ID), "")
	}
	pc := PodCtx{
		TaskType:    "read",
		WorkspaceID: entry.WorkspaceID,
		SyncID:      entry.ID,
		// TaskID empty → buildSyncPodTemplate sets TASK_ID via fieldRef to
		// metadata.name, which is unique per cron fire.
		Entry:     entry,
		Cron:      true,
		StartedBy: `{"trigger":"scheduled"}`,
	}
	return buildSyncPodTemplate(c.config, pc, cronSecretName(entry.ID))
}

func parseNodeSelector(raw string) map[string]string {
	if raw == "" {
		return nil
	}
	out := map[string]string{}
	if err := hjson.Unmarshal([]byte(raw), &out); err != nil {
		logging.Errorf("[cronjob-controller] invalid KUBERNETES_NODE_SELECTOR=%q, ignoring: %v", raw, err)
		return nil
	}
	return out
}

func sourceResources() v1.ResourceRequirements {
	return v1.ResourceRequirements{
		Limits: v1.ResourceList{
			v1.ResourceCPU:    *resource.NewMilliQuantity(int64(1000), resource.DecimalSI),
			v1.ResourceMemory: *resource.NewQuantity(int64(math.Pow(2, 33)), resource.BinarySI), // 8Gi
		},
		Requests: v1.ResourceList{
			v1.ResourceCPU:    *resource.NewMilliQuantity(int64(100), resource.DecimalSI),
			v1.ResourceMemory: *resource.NewQuantity(int64(math.Pow(2, 28)), resource.BinarySI), // 256Mi
		},
	}
}

func sidecarResources() v1.ResourceRequirements {
	return v1.ResourceRequirements{
		Limits: v1.ResourceList{
			v1.ResourceCPU:    *resource.NewMilliQuantity(int64(500), resource.DecimalSI),
			v1.ResourceMemory: *resource.NewQuantity(int64(math.Pow(2, 32)), resource.BinarySI), // 4Gi
		},
		Requests: v1.ResourceList{
			v1.ResourceCPU:    *resource.NewMilliQuantity(int64(0), resource.DecimalSI),
			v1.ResourceMemory: *resource.NewQuantity(int64(0), resource.BinarySI),
		},
	}
}

func smallResources() v1.ResourceRequirements {
	return v1.ResourceRequirements{
		Limits: v1.ResourceList{
			v1.ResourceCPU:    *resource.NewMilliQuantity(int64(500), resource.DecimalSI),
			v1.ResourceMemory: *resource.NewQuantity(int64(math.Pow(2, 29)), resource.BinarySI), // 512Mi
		},
		Requests: v1.ResourceList{
			v1.ResourceCPU:    *resource.NewMilliQuantity(int64(0), resource.DecimalSI),
			v1.ResourceMemory: *resource.NewQuantity(int64(0), resource.BinarySI),
		},
	}
}
