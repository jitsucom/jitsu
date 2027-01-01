package main

import (
	"encoding/json"
	"fmt"
	"github.com/distribution/reference"
	"os"
	"regexp"
	"strconv"
	"strings"

	"github.com/jitsucom/bulker/jitsubase/utils"
	v1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"
)

// manualPodAppValue tags one-shot Pods syncctl spawns in response to manual
// HTTP requests. Mirrors cronJobAppValue so dashboards can distinguish
// scheduled fires from manual runs while watchPodStatuses keeps observing
// both via the creator label.
const manualPodAppValue = "sync-manual"

// SyncOptions is the parsed shape of SyncEntry.Options + the equivalent
// inline blob shipped for ad-hoc check/discover when no SyncEntry exists.
type SyncOptions struct {
	SchemaChanges   string          `json:"schemaChanges"`
	VersionHash     string          `json:"versionHash"`
	Namespace       string          `json:"namespace"`
	TableNamePrefix string          `json:"tableNamePrefix"`
	ToSameCase      bool            `json:"toSameCase"`
	AddMeta         bool            `json:"addMeta"`
	Deduplicate     *bool           `json:"deduplicate"`
	FunctionsEnv    json.RawMessage `json:"functionsEnv"`
}

func parseSyncOptions(raw json.RawMessage) SyncOptions {
	var opts SyncOptions
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &opts)
	}
	return opts
}

func (o SyncOptions) DeduplicateFlag() bool {
	if o.Deduplicate != nil {
		return *o.Deduplicate
	}
	return true
}

// PodCtx is the consolidated input to buildSyncPodTemplate. Every Pod syncctl
// materializes — cron-fired read or manual spec/check/discover/read — flows
// through this struct, so the init-container chain and env scaffolding stay
// in one place.
//
// Exactly one of Entry / Inline is set:
//   - Entry  — sync-bound runs (cron read, manual read, manual sync-bound discover).
//     Source/destination configs + Options come from the entry.
//   - Inline — pre-save UX (spec/check, pre-save discover). Caller supplies
//     {package, version, source config wrapper, destination config}.
type PodCtx struct {
	TaskType    string // spec / check / discover / read
	WorkspaceID string
	SyncID      string // required when Entry is set
	TaskID      string // for cron read leave empty → field-ref to metadata.name
	StorageKey  string
	StartedBy   string // JSON literal: `{"trigger":"scheduled"}` / `{"trigger":"manual",...}`

	Entry  *SyncEntry
	Inline *InlinePayload

	// Cron=true enables admission's jitter (sub-minute spread for syncs that
	// share a schedule). Manual runs always skip jitter.
	Cron bool

	// Per-run overrides forwarded from query string. Empty string means "not
	// supplied" — the sidecar's env-driven defaults apply.
	FullSync string
	Debug    string
}

// InlinePayload is the pre-save UX path's request body wrapped as a value the
// builder can consume the same way it consumes SyncEntry.
type InlinePayload struct {
	Package           string          `json:"package"`
	Version           string          `json:"version"`
	StorageKey        string          `json:"storageKey"`
	Source            json.RawMessage `json:"source"`            // wrapper {package,version,authorized,credentials}
	DestinationConfig json.RawMessage `json:"destinationConfig"` // raw destination config
	Options           json.RawMessage `json:"options"`           // rarely set inline
}

// PackageRef returns the (package, version, storageKey) tuple regardless of
// whether the run is sync-bound or inline.
func (c *PodCtx) PackageRef() (pkg, version, storageKey string) {
	if c.Entry != nil {
		opts := parseSyncOptions(c.Entry.Options)
		return c.Entry.Source.Package, c.Entry.Source.Version, opts.VersionHash
	}
	if c.Inline != nil {
		return c.Inline.Package, c.Inline.Version, c.Inline.StorageKey
	}
	return "", "", ""
}

// Options returns the parsed SyncOptions for whichever payload variant the
// PodCtx carries.
func (c *PodCtx) Options() SyncOptions {
	if c.Entry != nil {
		return parseSyncOptions(c.Entry.Options)
	}
	if c.Inline != nil {
		return parseSyncOptions(c.Inline.Options)
	}
	return SyncOptions{}
}

// SourceWrapperJSON returns the bytes destined for serviceConfig.json inside
// the per-Pod Secret — the {package, version, authorized, credentials} blob
// that oauth-refresh reads to decide whether to call Nango.
func (c *PodCtx) SourceWrapperJSON() ([]byte, error) {
	if c.Entry != nil {
		return json.Marshal(c.Entry.Source)
	}
	if c.Inline != nil && len(c.Inline.Source) > 0 {
		// Rebuild the inline wrapper instead of forwarding the caller's bytes: decoded with exact keys (the last of
		// duplicate keys wins) and encoded again, it carries exactly one "credentials", the value the policies checked
		// (sourceCredentials). Scheduled runs already re-encode their wrapper from the parsed SyncSourceConfig above.
		var wrapper map[string]json.RawMessage
		if err := json.Unmarshal(c.Inline.Source, &wrapper); err != nil || wrapper == nil {
			return nil, fmt.Errorf("inline source config is not a JSON object")
		}
		return json.Marshal(wrapper)
	}
	return nil, fmt.Errorf("PodCtx has no source config to materialize")
}

// DestinationConfigJSON returns destinationConfig.json bytes. May be nil for
// spec/check/discover that don't need a destination.
func (c *PodCtx) DestinationConfigJSON() []byte {
	if c.Entry != nil {
		return c.Entry.Destination
	}
	if c.Inline != nil {
		return c.Inline.DestinationConfig
	}
	return nil
}

// needsConfigSecret reports whether the Pod needs a serviceConfig.json
// (i.e. anything past `spec`).
func (c *PodCtx) needsConfigSecret() bool {
	return c.TaskType != "spec"
}

// needsDestinationConfig reports whether the sidecar delivers to a destination and so needs its config.
// Only read does; spec, check and discover never touch the destination.
func (c *PodCtx) needsDestinationConfig() bool {
	return c.TaskType == "read"
}

const (
	destinationConfigVolumeName = "destination-config"
	destinationConfigDir        = "/destination-config"
	destinationConfigFile       = "destinationConfig.json"
)

const (
	destinationGuardContainerName = "destination-guard"
	// sharedDestinationConfigPath is where an oauth-refresh older than DESTINATION_CONFIG_PATH writes the destination
	// config. In a Pod from this template, the file must never exist.
	sharedDestinationConfigPath = "/shared/" + destinationConfigFile
	// destinationGuardTerminationLog is Kubernetes' default termination message path, set explicitly because the
	// guard writes to it: the task record copies a terminated container's message (accumulatePodStatus).
	destinationGuardTerminationLog = "/dev/termination-log"
)

// sidecarImagePullPolicy is shared by every container that runs the sidecar image. oauth-refresh writes the
// destination snapshot and the sidecar reads it, so with a mutable tag they must not run different cached versions.
const sidecarImagePullPolicy = v1.PullAlways

// destinationConfigPathEnv tells oauth-refresh where to write the destination config snapshot and the sidecar where
// to read it. Without it (a template from before this variable), both use /shared/destinationConfig.json.
var destinationConfigPathEnv = v1.EnvVar{Name: "DESTINATION_CONFIG_PATH", Value: destinationConfigDir + "/" + destinationConfigFile}

// needsAdmission reports whether the admission init container (quota +
// lease) should run. Only `read` gates on admission — spec/check/discover
// are independent of per-sync leasing & quota.
func (c *PodCtx) needsAdmission() bool {
	return c.TaskType == "read"
}

// needsLeaseRenewal reports whether the sidecar should renew the per-sync
// Lease in the background. Only read holds a lease.
func (c *PodCtx) needsLeaseRenewal() bool {
	return c.TaskType == "read"
}

// needsKubernetesAPI reports whether any container of the Pod calls the
// Kubernetes API: admission acquires the lease, the sidecar renews and
// releases it. Only then does the Pod get a ServiceAccount token.
func (c *PodCtx) needsKubernetesAPI() bool {
	return c.needsAdmission() || c.needsLeaseRenewal()
}

// needsLoadCatalogState reports whether the load-catalog-state init runs.
// Only read consumes catalog+state files.
func (c *PodCtx) needsLoadCatalogState() bool {
	return c.TaskType == "read"
}

// needsOauthRefresh reports whether the oauth-refresh init runs. spec doesn't
// need it (no config); everything else does.
func (c *PodCtx) needsOauthRefresh() bool {
	return c.TaskType != "spec"
}

// needsDiscoverInit returns true when the read Pod should run a discover
// pass before load-catalog-state, to refresh the catalog when the user
// requested it (Options.SchemaChanges == fields/streams). Only applies to
// the read task type; the standalone discover task uses the source's
// discover command as the main container instead.
func (c *PodCtx) needsDiscoverInit() bool {
	if c.TaskType != "read" {
		return false
	}
	opts := c.Options()
	return opts.SchemaChanges == "fields" || opts.SchemaChanges == "streams"
}

// sourceCommand returns the shell command run inside the `source` container
// for non-read tasks. read has its own command (uses /shared/catalog.json +
// state.json) and writes through pipes; the others write straight to pipes
// without state/catalog inputs.
func (c *PodCtx) sourceCommand() string {
	switch c.TaskType {
	case "spec":
		return `eval "$AIRBYTE_ENTRYPOINT spec" 2> /pipes/stderr > /pipes/stdout`
	case "check":
		return `eval "$AIRBYTE_ENTRYPOINT check --config /shared/config.json" 2> /pipes/stderr > /pipes/stdout`
	case "discover":
		return `eval "$AIRBYTE_ENTRYPOINT discover --config /shared/config.json" 2> /pipes/stderr > /pipes/stdout`
	case "read":
		debug := ""
		if c.Debug == "true" {
			debug = "--debug "
		}
		return fmt.Sprintf(`eval "$AIRBYTE_ENTRYPOINT read %s--config /shared/config.json --catalog /shared/catalog.json --state /shared/state.json" 2> /pipes/stderr > /pipes/stdout`, debug)
	}
	return ""
}

// startedByOrDefault returns the StartedBy JSON, defaulting based on Cron flag
// when the caller didn't supply one.
func (c *PodCtx) startedByOrDefault() string {
	if c.StartedBy != "" {
		return c.StartedBy
	}
	if c.Cron {
		return `{"trigger":"scheduled"}`
	}
	return `{"trigger":"manual"}`
}

// terminateSentinel is coordination with the sidecar, not an isolation boundary.
const terminateSentinel = "/shared/terminate"

// terminableCommand keeps a shell as PID 1. Lease loss uses USR1 to stop the
// namespace immediately; ordinary TERM/INT is forwarded to the connector and
// waits for it, with Kubernetes enforcing the Pod's termination grace period.
// cmd must exec the connector so $! names its entrypoint, not an intermediate shell.
func terminableCommand(cmd, sentinel string) string {
	return fmt.Sprintf(`pid=
trap 'exit 143' USR1
trap '
    trap "" TERM INT
    # Between starting the connector and saving its PID, $! already names it.
    # Once the watcher starts, only the saved PID identifies the connector.
    pid=${pid:-$!}
    if [ -n "$pid" ]; then
        kill -TERM "$pid" 2>/dev/null
        wait "$pid"
    fi
    exit 143
' TERM INT
%[1]s &
pid=$!
( while [ ! -e %[2]s ]; do sleep 1; done; kill -USR1 $$ ) &
watcher=$!
wait "$pid"
rc=$?
# The polling subshell has no cleanup. TERM can race its trap reset at fork.
kill -KILL "$watcher" 2>/dev/null
wait "$watcher" 2>/dev/null
exit "$rc"`, cmd, sentinel)
}

var k8sDollar = regexp.MustCompile(`\$[$(]`)

// Escape shell PID/command substitution from Kubernetes command/args expansion.
func k8sEscape(script string) string {
	return k8sDollar.ReplaceAllStringFunc(script, func(m string) string {
		if m == "$$" {
			return "$$$$"
		}
		return "$$("
	})
}

func (c *Config) syncFastShutdownEnabled(syncID string) bool {
	for _, id := range strings.Split(c.SyncFastShutdownIDs, ",") {
		id = strings.TrimSpace(id)
		if id == "*" || (syncID != "" && id == syncID) {
			return true
		}
	}
	return false
}

// sourceImageAllowed reports whether a connector image may be started. With SYNC_ALLOWED_IMAGE_PREFIXES unset every
// image is allowed.
func (c *Config) sourceImageAllowed(pkg string) bool {
	// One meaning everywhere: the same rules connectorPolicyRefusal applies (see imageAllowed).
	if strings.TrimSpace(c.SyncAllowedImagePrefixes) == "" {
		return true
	}
	named, err := reference.ParseNormalizedNamed(strings.ToLower(strings.TrimSpace(pkg)))
	if err != nil {
		return false
	}
	if named, err = canonicalizeNamed(named); err != nil {
		return false
	}
	return c.imageAllowed(named)
}

// syncCredential projects exactly one controller key into a trusted container.
// Unconfigured optional credentials stay empty. Never fall back to plaintext.
func (c *Config) syncCredential(name, key, value string) v1.EnvVar {
	// A missing token after an envFrom refresh would silently disable quota checks.
	required := name == "DATABASE_URL" || name == "CONSOLE_TOKEN"
	if c.SyncRuntimeSecret == "" || (value == "" && !required) {
		// Kubelet expands literals against previous env entries, including user options.
		return v1.EnvVar{Name: name, Value: k8sEscape(value)}
	}
	return c.syncSecretRef(name, key)
}

func (c *Config) syncSecretRef(name, key string) v1.EnvVar {
	return v1.EnvVar{Name: name, ValueFrom: &v1.EnvVarSource{
		SecretKeyRef: &v1.SecretKeySelector{
			LocalObjectReference: v1.LocalObjectReference{Name: c.SyncRuntimeSecret},
			Key:                  key,
		},
	}}
}

// Used for optional credentials and keys validated by init containers.
// Waiting in kubelet for a missing init key can outlast the admission lease.
func optionalKeyRef(env v1.EnvVar) v1.EnvVar {
	if env.ValueFrom != nil {
		env.ValueFrom.SecretKeyRef.Optional = ptr.To(true)
	}
	return env
}

func (c *Config) syncDatabaseEnv() v1.EnvVar {
	if c.SidecarDatabaseURL != "" {
		return c.syncCredential("DATABASE_URL", "SYNCCTL_SIDECAR_DATABASE_URL", c.SidecarDatabaseURL)
	}
	return c.syncCredential("DATABASE_URL", "SYNCCTL_DATABASE_URL", c.DatabaseURL)
}

// buildSyncPodTemplate is the single source of truth for the autonomous
// (init-container-driven) Pod layout. cron reconciler wraps it in a
// JobTemplateSpec; manual one-shots wrap it in a bare Pod.
//
// secretName is the in-namespace Secret containing serviceConfig.json (and,
// for read, destinationConfig.json). Caller is responsible for creating it
// before the Pod starts.
func buildSyncPodTemplate(c *Config, pc PodCtx, secretName string) v1.PodTemplateSpec {
	opts := pc.Options()
	pkg, ver, storageKey := pc.PackageRef()
	// The Pod pulls the canonical reference the connector policies approved (connectorPolicyRefusal runs before any
	// Pod or CronJob is built), never the original "<package>:<version>" string, so the runtime cannot read a spelling
	// differently from the policies. For every image in use this is the same string as before.
	sourceImage := fmt.Sprintf("%s:%s", pkg, ver)
	if named, err := parseConnectorReference(pkg, ver); err == nil {
		sourceImage = connectorImage(named)
	}

	configMount := v1.VolumeMount{Name: "config", MountPath: "/config"}
	sharedMount := v1.VolumeMount{Name: "shared", MountPath: "/shared"}
	pipesMount := v1.VolumeMount{Name: "pipes", MountPath: "/pipes"}

	syncID := pc.SyncID
	if syncID == "" && pc.Entry != nil {
		syncID = pc.Entry.ID
	}
	workspaceID := pc.WorkspaceID
	if workspaceID == "" && pc.Entry != nil {
		workspaceID = pc.Entry.WorkspaceID
	}
	fromID := ""
	authorized := false
	if pc.Entry != nil {
		fromID = pc.Entry.FromID
		authorized = pc.Entry.Source.Authorized
	} else if pc.Inline != nil && len(pc.Inline.Source) > 0 {
		// Inline check/discover: pull `id` out of the source-config wrapper so
		// oauth-refresh can fetch the Nango connection (`sync-source.${FROM_ID}`).
		// Console ships ServiceConfig with the service id, but only for
		// inline payloads — spec runs (no Source) leave FROM_ID empty, which
		// is fine because oauth-refresh isn't part of the spec init chain.
		var src struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(pc.Inline.Source, &src); err == nil {
			fromID = src.ID
		}
		// Match the exact key used by runOAuthRefresh. Struct decoding folds case.
		var wrapper map[string]json.RawMessage
		if json.Unmarshal(pc.Inline.Source, &wrapper) == nil {
			_ = json.Unmarshal(wrapper["authorized"], &authorized)
		}
	}
	startedBy := pc.startedByOrDefault()

	// Env shared by every sync-sidecar invocation in the Pod (init + main).
	baseEnv := []v1.EnvVar{
		{Name: "SYNC_ID", Value: syncID},
		{Name: "WORKSPACE_ID", Value: workspaceID},
		{Name: "FROM_ID", Value: fromID},
		{Name: "PACKAGE", Value: pkg},
		{Name: "PACKAGE_VERSION", Value: ver},
		{Name: "STORAGE_KEY", Value: storageKey},
		{Name: "KUBE_NAMESPACE", Value: c.KubernetesNamespace},
		{Name: "POD_NAME", ValueFrom: &v1.EnvVarSource{FieldRef: &v1.ObjectFieldSelector{FieldPath: "metadata.name"}}},
		{Name: "LOG_LEVEL", Value: c.LogLevel},
		{Name: "DB_LOG_LEVEL", Value: c.DBLogLevel},
	}

	if c.SyncRuntimeSecret != "" {
		baseEnv = append(baseEnv, v1.EnvVar{Name: "SYNC_RUNTIME_SECRET_ENABLED", Value: "true"})
	}

	// TASK_ID env: for cron reads the descriptor's TaskID is empty by design
	// (each fire gets a unique pod-name TaskID); set via field-ref so the
	// sidecar sees the same string watchPodStatuses derives from pod.Name.
	// Manual runs supply a concrete TaskID via the caller.
	var taskIDEnv v1.EnvVar
	if pc.TaskID == "" {
		taskIDEnv = v1.EnvVar{Name: "TASK_ID", ValueFrom: &v1.EnvVarSource{FieldRef: &v1.ObjectFieldSelector{FieldPath: "metadata.name"}}}
	} else {
		taskIDEnv = v1.EnvVar{Name: "TASK_ID", Value: pc.TaskID}
	}

	var initContainers []v1.Container

	if pc.needsAdmission() {
		// admission: combined gate that runs jitter → quota-check → lease-acquire
		// in a single init container (sidecar subcommand `admission`). Manual
		// reads disable jitter via JITTER_MAX_SECONDS=0; cron reads keep it.
		jitterMax := 0
		if pc.Cron {
			jitterMax = int(c.JitterMaxSeconds)
		}
		admissionEnv := append([]v1.EnvVar{}, baseEnv...)
		admissionEnv = append(admissionEnv,
			v1.EnvVar{Name: "CONSOLE_URL", Value: c.ConsoleURL},
			v1.EnvVar{Name: "JITTER_MAX_SECONDS", Value: strconv.Itoa(jitterMax)},
			taskIDEnv,
			v1.EnvVar{Name: "STARTED_BY", Value: startedBy},
		)
		if strings.TrimRight(c.ConsoleURL, "/") != "" {
			admissionEnv = append(admissionEnv, c.syncCredential("CONSOLE_TOKEN", "SYNCCTL_CONSOLE_TOKEN", c.ConsoleToken))
		}
		initContainers = append(initContainers, v1.Container{
			Name:            "admission",
			Image:           c.SidecarImage,
			ImagePullPolicy: sidecarImagePullPolicy,
			Command:         []string{"/app/sidecar", "admission"},
			Env:             admissionEnv,
			VolumeMounts:    []v1.VolumeMount{serviceAccountTokenMount},
			Resources:       smallResources(),
		})
	}

	if pc.needsOauthRefresh() {
		// oauth-refresh: reads /config/serviceConfig.json, unwraps `credentials`
		// (calling Nango first when authorized=true) and writes the airbyte
		// config to /shared/config.json. For reads it also snapshots
		// destinationConfig.json into the private destination volume
		// (DESTINATION_CONFIG_PATH), never into /shared, which the source mounts.
		oauthEnv := append([]v1.EnvVar{}, baseEnv...)
		// A scheduled Job can see a newer source Secret than its template.
		// Let oauth-refresh decide from the mounted config at startup.
		if (pc.Cron || authorized) && c.NangoAPIHost != "" && c.NangoSecretKey != "" {
			oauthEnv = append(oauthEnv,
				v1.EnvVar{Name: "NANGO_API_HOST", Value: c.NangoAPIHost},
				optionalKeyRef(c.syncCredential("NANGO_SECRET_KEY", "SYNCCTL_NANGO_SECRET_KEY", c.NangoSecretKey)),
			)
			if pkg == "airbyte/source-google-ads" {
				oauthEnv = append(oauthEnv, optionalKeyRef(c.syncCredential("GOOGLE_ADS_DEVELOPER_TOKEN", "SYNCCTL_GOOGLE_ADS_DEVELOPER_TOKEN", c.GoogleAdsDeveloperToken)))
			}
		}
		oauthMounts := []v1.VolumeMount{configMount, sharedMount}
		if pc.needsDestinationConfig() {
			oauthEnv = append(oauthEnv, destinationConfigPathEnv)
			oauthMounts = append(oauthMounts, v1.VolumeMount{Name: destinationConfigVolumeName, MountPath: destinationConfigDir})
		}
		initContainers = append(initContainers, v1.Container{
			Name:            "oauth-refresh",
			Image:           c.SidecarImage,
			ImagePullPolicy: sidecarImagePullPolicy,
			Command:         []string{"/app/sidecar", "oauth-refresh"},
			Env:             oauthEnv,
			VolumeMounts:    oauthMounts,
			Resources:       smallResources(),
		})
	}

	if pc.needsDestinationConfig() {
		// destination-guard: fail the Pod, before any container runs the connector image, if the destination config
		// was written to /shared. Only an oauth-refresh from a sidecar image older than this template does that (it
		// ignores DESTINATION_CONFIG_PATH). Failing closed turns that version mismatch into a visible error instead
		// of a sync that succeeds while the connector can read the destination's credentials.
		// It runs on the sidecar image, which already sees /shared, and mounts /shared read-only: the check needs no
		// other image or write access next to the source's credentials. The message goes to the termination log too,
		// which the task record keeps after the Pod is deleted.
		initContainers = append(initContainers, v1.Container{
			Name:            destinationGuardContainerName,
			Image:           c.SidecarImage,
			ImagePullPolicy: sidecarImagePullPolicy,
			Command: []string{"sh", "-c", fmt.Sprintf(
				`if [ -e %[1]s ]; then msg="ERROR: %[1]s exists: the sidecar image (%[2]s) is older than syncctl and does not support DESTINATION_CONFIG_PATH. Update the sidecar image."; echo "$msg" >&2; echo "$msg" > %[3]s; exit 1; fi`,
				sharedDestinationConfigPath, c.SidecarImage, destinationGuardTerminationLog)},
			TerminationMessagePath: destinationGuardTerminationLog,
			VolumeMounts:           []v1.VolumeMount{{Name: sharedMount.Name, MountPath: sharedMount.MountPath, ReadOnly: true}},
			Resources:              smallResources(),
		})
	}

	if pc.needsDiscoverInit() {
		// Inline discover before load-catalog-state when SchemaChanges asked
		// for it. Capture mixed JSONL output to /shared/discover.jsonl for
		// load-catalog-state to parse.
		initContainers = append(initContainers, v1.Container{
			Name:  "discover",
			Image: sourceImage,
			Command: []string{"sh", "-c",
				`eval "$AIRBYTE_ENTRYPOINT discover --config /shared/config.json" > /shared/discover.jsonl 2> /shared/discover.stderr`},
			Env: []v1.EnvVar{
				{Name: "USE_STREAM_CAPABLE_STATE", Value: "true"},
				{Name: "AUTO_DETECT_SCHEMA", Value: "true"},
			},
			VolumeMounts: []v1.VolumeMount{sharedMount},
			Resources:    sourceResources(),
		})
	}

	if pc.needsLoadCatalogState() {
		loadEnv := append([]v1.EnvVar{}, baseEnv...)
		optionsJSON := ""
		if pc.Entry != nil {
			optionsJSON = string(pc.Entry.Options)
		} else if pc.Inline != nil {
			optionsJSON = string(pc.Inline.Options)
		}
		loadEnv = append(loadEnv, v1.EnvVar{Name: "OPTIONS_JSON", Value: optionsJSON}, optionalKeyRef(c.syncDatabaseEnv()))
		initContainers = append(initContainers, v1.Container{
			Name:            "load-catalog-state",
			Image:           c.SidecarImage,
			ImagePullPolicy: sidecarImagePullPolicy,
			Command:         []string{"/app/sidecar", "load-catalog-state"},
			Env:             loadEnv,
			VolumeMounts:    []v1.VolumeMount{configMount, sharedMount},
			Resources:       smallResources(),
		})
	}

	// pipes-init: always present (creates the FIFOs source ↔ sidecar share).
	initContainers = append(initContainers, v1.Container{
		Name:         "pipes-init",
		Image:        "alpine",
		Command:      []string{"sh", "-c", "mkfifo /pipes/stdout; mkfifo /pipes/stderr; chmod 777 /pipes/*"},
		VolumeMounts: []v1.VolumeMount{pipesMount},
		Resources:    smallResources(),
	})

	// Sidecar env. COMMAND tells the sidecar which subprotocol to run; the
	// existing sidecar code dispatches on this value.
	sidecarEnv := append([]v1.EnvVar{}, baseEnv...)
	sidecarEnv = append(sidecarEnv,
		v1.EnvVar{Name: "STDOUT_PIPE_FILE", Value: "/pipes/stdout"},
		v1.EnvVar{Name: "STDERR_PIPE_FILE", Value: "/pipes/stderr"},
		v1.EnvVar{Name: "COMMAND", Value: pc.TaskType},
		v1.EnvVar{Name: "TASK_TIMEOUT_HOURS", Value: strconv.Itoa(c.TaskTimeoutHours)},
		v1.EnvVar{Name: "LOCAL_INGEST_ENDPOINT", Value: c.LocalIngestEndpoint},
		v1.EnvVar{Name: "GLOBAL_INGEST_ENDPOINT", Value: c.GlobalIngestEndpoint},
		v1.EnvVar{Name: "CONFIGS_PATH", Value: "/shared"},
		v1.EnvVar{Name: "STARTED_BY", Value: startedBy},
		taskIDEnv,
	)
	// STARTED_AT is intentionally not set: the env fieldRef API can't reach
	// pod.status.startTime, and any baked timestamp would either go stale
	// (cron template is reused) or differ from k8s's own notion of pod start.
	// The sidecar falls back to its own boot time (sync-sidecar/main.go:113),
	// which equals pod start. watchPodStatuses derives the same value from
	// pod.Status.StartTime so INIT_TIMEOUT/TIME_EXCEEDED math is k8s-sourced.
	if pc.needsLeaseRenewal() {
		sidecarEnv = append(sidecarEnv, v1.EnvVar{Name: "RENEW_LEASE", Value: "true"})
	}
	if pc.TaskType == "read" {
		// Read-mode behavior knobs consumed by ReadSideCar from env (mirrors
		// the legacy /read path which got them via query string).
		sidecarEnv = append(sidecarEnv,
			v1.EnvVar{Name: "NAMESPACE", Value: opts.Namespace},
			v1.EnvVar{Name: "TABLE_NAME_PREFIX", Value: opts.TableNamePrefix},
			v1.EnvVar{Name: "TO_SAME_CASE", Value: strconv.FormatBool(opts.ToSameCase)},
			v1.EnvVar{Name: "ADD_META", Value: strconv.FormatBool(opts.AddMeta)},
			v1.EnvVar{Name: "DEDUPLICATE", Value: strconv.FormatBool(opts.DeduplicateFlag())},
			v1.EnvVar{Name: "FUNCTIONS_ENV", Value: string(opts.FunctionsEnv)},
			v1.EnvVar{Name: "FULL_SYNC", Value: pc.FullSync},
		)
		// Optional AWS credentials passthrough (kept from the legacy reactive
		// path — some destinations rely on it).
		for _, key := range []string{"AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"} {
			if v := envOrEmpty(key); v != "" {
				sidecarEnv = append(sidecarEnv, optionalKeyRef(c.syncCredential(key, key, v)))
			}
		}
		if v := envOrEmpty("AWS_DEFAULT_REGION"); v != "" {
			sidecarEnv = append(sidecarEnv, v1.EnvVar{Name: "AWS_DEFAULT_REGION", Value: v})
		}
	}
	if c.ClickhouseURL != "" || c.ClickhouseHost != "" {
		username := v1.EnvVar{Name: "CLICKHOUSE_USERNAME", Value: c.ClickhouseUsername}
		password := v1.EnvVar{Name: "CLICKHOUSE_PASSWORD", Value: k8sEscape(c.ClickhousePassword)}
		if c.SyncRuntimeSecret != "" {
			// Always reference both keys so a passwordless account can rotate to a
			// named user without waiting for another template reconciliation.
			username = c.syncSecretRef("CLICKHOUSE_USERNAME", "SYNCCTL_CLICKHOUSE_USERNAME")
			password = c.syncSecretRef("CLICKHOUSE_PASSWORD", "SYNCCTL_CLICKHOUSE_PASSWORD")
			if c.ClickhouseUsername == "" || c.ClickhouseURL != "" {
				username = optionalKeyRef(username)
			}
			if c.ClickhousePassword == "" {
				password = optionalKeyRef(password)
			}
		}
		if c.ClickhouseURL != "" {
			// A password in the URL takes precedence over the separate key.
			if parsed, err := utils.ParseClickhouseURL(c.ClickhouseURL); err == nil && parsed.Password != "" {
				password = optionalKeyRef(password)
			}
			sidecarEnv = append(sidecarEnv, c.syncCredential("CLICKHOUSE_URL", "SYNCCTL_CLICKHOUSE_URL", c.ClickhouseURL))
		}
		if c.ClickhouseHost != "" {
			sidecarEnv = append(sidecarEnv, v1.EnvVar{Name: "CLICKHOUSE_HOST", Value: c.ClickhouseHost})
		}
		sidecarEnv = append(sidecarEnv,
			v1.EnvVar{Name: "CLICKHOUSE_DATABASE", Value: c.ClickhouseDatabase},
			username,
			password,
			v1.EnvVar{Name: "CLICKHOUSE_SSL", Value: fmt.Sprintf("%t", c.ClickhouseSSL)},
		)
	}

	// Kubernetes expands earlier environment variables in later literal values.
	// Keep credentials after all user-supplied options, including FUNCTIONS_ENV.
	sidecarEnv = append(sidecarEnv, c.syncDatabaseEnv())

	taskDescriptor := pc.taskDescriptor()
	annotations := taskDescriptor.ExtractAnnotations()
	// Let finite connector jobs finish during autoscaled blue-green's
	// pre-drain wait instead of being evicted by autoscaler scale-down.
	annotations["cluster-autoscaler.kubernetes.io/safe-to-evict"] = "false"

	appLabel := manualPodAppValue
	if pc.Cron {
		appLabel = cronJobAppValue
	}

	labels := map[string]string{
		k8sCreatorLabel: k8sCreatorLabelValue,
		labelManagedBy:  managedByValue,
		labelAppName:    appLabel,
	}
	// The controller chooses the task type. The source payload must never
	// grant a spec pod the private database access required by checks.
	if pc.Inline != nil {
		labels["jitsu.com/sync-task"] = pc.TaskType
	}
	if syncID != "" {
		labels[labelSyncID] = syncID
	}
	if workspaceID != "" {
		labels[labelWorkspaceID] = workspaceID
	}

	volumes := []v1.Volume{
		{Name: "shared", VolumeSource: v1.VolumeSource{EmptyDir: &v1.EmptyDirVolumeSource{}}},
		{Name: "pipes", VolumeSource: v1.VolumeSource{EmptyDir: &v1.EmptyDirVolumeSource{}}},
	}
	if pc.needsKubernetesAPI() {
		volumes = append(volumes, serviceAccountTokenVolume())
	}
	if pc.needsConfigSecret() && secretName != "" {
		volumes = append(volumes, v1.Volume{
			Name:         "config",
			VolumeSource: v1.VolumeSource{Secret: &v1.SecretVolumeSource{SecretName: secretName}},
		})
	}

	// Containers: spec/check/discover use the source connector for the actual
	// task; read uses the source connector for streaming records via pipes.
	// In all cases the sidecar reads pipes and persists results.
	sourceVolumeMounts := []v1.VolumeMount{sharedMount, pipesMount}
	sidecarVolumeMounts := []v1.VolumeMount{sharedMount, pipesMount}
	if pc.needsLeaseRenewal() {
		sidecarVolumeMounts = append(sidecarVolumeMounts, serviceAccountTokenMount)
	}
	if pc.needsDestinationConfig() {
		// A private snapshot of the destination config: oauth-refresh copies it from the Secret at Pod start, and only
		// the sidecar reads it. An emptyDir, not the Secret itself, so an in-place Secret update during the run cannot
		// change the destination of a read that has already started. The source and discover containers never mount it.
		volumes = append(volumes, v1.Volume{Name: destinationConfigVolumeName, VolumeSource: v1.VolumeSource{EmptyDir: &v1.EmptyDirVolumeSource{}}})
		sidecarVolumeMounts = append(sidecarVolumeMounts, v1.VolumeMount{Name: destinationConfigVolumeName, MountPath: destinationConfigDir, ReadOnly: true})
		sidecarEnv = append(sidecarEnv, destinationConfigPathEnv)
	}

	sourceCommand := pc.sourceCommand()
	if sourceCommand != "" && c.syncFastShutdownEnabled(syncID) {
		// The commands are generated above, never user-supplied shell scripts.
		sourceCommand = strings.Replace(sourceCommand, `eval "`, `eval "exec `, 1)
		sourceCommand = k8sEscape(terminableCommand(sourceCommand, terminateSentinel))
		sidecarEnv = append(sidecarEnv, v1.EnvVar{Name: "TERMINATE_SENTINEL", Value: terminateSentinel})
	}

	containers := []v1.Container{
		{
			Name:    "source",
			Image:   sourceImage,
			Command: []string{"sh", "-c", sourceCommand},
			Env: []v1.EnvVar{
				{Name: "USE_STREAM_CAPABLE_STATE", Value: "true"},
				{Name: "AUTO_DETECT_SCHEMA", Value: "true"},
				{Name: "JAVA_OPTS", Value: "-Xmx7000m"},
			},
			VolumeMounts: sourceVolumeMounts,
			Resources:    sourceResources(),
		},
		{
			Name:            "sidecar",
			Image:           c.SidecarImage,
			ImagePullPolicy: sidecarImagePullPolicy,
			Env:             sidecarEnv,
			VolumeMounts:    sidecarVolumeMounts,
			Resources:       sidecarResources(),
		},
	}

	if c.ExtraCAConfigMap != "" && pc.needsAdmission() {
		volumes = append(volumes, v1.Volume{Name: "extra-ca", VolumeSource: v1.VolumeSource{ConfigMap: &v1.ConfigMapVolumeSource{
			LocalObjectReference: v1.LocalObjectReference{Name: c.ExtraCAConfigMap},
			Items:                []v1.KeyToPath{{Key: "ca.crt", Path: "ca.crt"}},
		}}})
		for i := range initContainers {
			if initContainers[i].Name == "admission" {
				initContainers[i].VolumeMounts = append(initContainers[i].VolumeMounts, v1.VolumeMount{Name: "extra-ca", MountPath: "/etc/jitsu-ca", ReadOnly: true})
				initContainers[i].Env = append(initContainers[i].Env, v1.EnvVar{Name: "SSL_CERT_FILE", Value: "/etc/jitsu-ca/ca.crt"})
			}
		}
	}
	return v1.PodTemplateSpec{
		ObjectMeta: metav1.ObjectMeta{
			Labels:      labels,
			Annotations: annotations,
		},
		Spec: v1.PodSpec{
			RestartPolicy:                 v1.RestartPolicyNever,
			ShareProcessNamespace:         ptr.To(false),
			TerminationGracePeriodSeconds: ptr.To(int64(c.ContainerGraceShutdownSeconds)),
			ServiceAccountName:            c.syncPodServiceAccount(&pc),
			AutomountServiceAccountToken:  ptr.To(false),
			NodeSelector:                  parseNodeSelector(c.KubernetesNodeSelector),
			InitContainers:                initContainers,
			Containers:                    containers,
			Volumes:                       volumes,
		},
	}
}

// taskDescriptor projects the PodCtx into a TaskDescriptor that
// ExtractAnnotations() can serialize. Used to annotate the Pod so
// watchPodStatuses can correlate pod events to (syncId/taskId/package/…).
func (c *PodCtx) taskDescriptor() TaskDescriptor {
	opts := c.Options()
	pkg, ver, storageKey := c.PackageRef()
	td := TaskDescriptor{
		TaskType:        c.TaskType,
		WorkspaceId:     c.WorkspaceID,
		SyncID:          c.SyncID,
		TaskID:          c.TaskID,
		StorageKey:      storageKey,
		Package:         pkg,
		PackageVersion:  ver,
		Namespace:       opts.Namespace,
		TableNamePrefix: opts.TableNamePrefix,
		ToSameCase:      strconv.FormatBool(opts.ToSameCase),
		AddMeta:         strconv.FormatBool(opts.AddMeta),
		Deduplicate:     strconv.FormatBool(opts.DeduplicateFlag()),
		FullSync:        c.FullSync,
		Debug:           c.Debug,
		StartedBy:       c.startedByOrDefault(),
		// StartedAt intentionally omitted — watchPodStatuses populates it
		// from pod.Status.StartTime at observation time so the math doesn't
		// depend on a baked template timestamp.
	}
	if c.Entry != nil && td.WorkspaceId == "" {
		td.WorkspaceId = c.Entry.WorkspaceID
	}
	if c.Entry != nil && td.SyncID == "" {
		td.SyncID = c.Entry.ID
	}
	return td
}

// envOrEmpty mirrors job_runner's old createPod which forwarded a few
// AWS_* envs from syncctl's own environment into the sidecar. Stays out
// of Config because these are deploy-time injected, not configured.
func envOrEmpty(name string) string {
	return os.Getenv(name)
}

// The sync pod does not automount its ServiceAccount token: Kubernetes would
// put it in every container, connector images included, where any file-reading
// connector could return it. Only admission (lease acquire) and the sidecar
// of a read (lease renew/release) call the Kubernetes API, so only they mount
// it, and spec/check/discover Pods get no token at all.
const (
	serviceAccountTokenVolumeName = "sa-token"
	serviceAccountTokenPath       = "/var/run/secrets/kubernetes.io/serviceaccount"
	// Must stay 3607, the value kubelet uses for the automounted token. The API
	// server extends tokens requested with exactly this lifetime (GKE: to about a
	// year), and the sidecar reads the token once and reuses it for runs that
	// can last hours. Any other value would make lease renewal fail after it.
	serviceAccountTokenExpirationSeconds = 3607
)

var serviceAccountTokenMount = v1.VolumeMount{Name: serviceAccountTokenVolumeName, MountPath: serviceAccountTokenPath, ReadOnly: true}

// serviceAccountTokenVolume reproduces the automounted kube-api-access volume:
// token, cluster CA and namespace at their usual file names.
func serviceAccountTokenVolume() v1.Volume {
	return v1.Volume{Name: serviceAccountTokenVolumeName, VolumeSource: v1.VolumeSource{Projected: &v1.ProjectedVolumeSource{
		DefaultMode: ptr.To(int32(0o644)),
		Sources: []v1.VolumeProjection{
			{ServiceAccountToken: &v1.ServiceAccountTokenProjection{Path: "token", ExpirationSeconds: ptr.To(int64(serviceAccountTokenExpirationSeconds))}},
			{ConfigMap: &v1.ConfigMapProjection{
				LocalObjectReference: v1.LocalObjectReference{Name: "kube-root-ca.crt"},
				Items:                []v1.KeyToPath{{Key: "ca.crt", Path: "ca.crt"}},
			}},
			{DownwardAPI: &v1.DownwardAPIProjection{Items: []v1.DownwardAPIVolumeFile{
				{Path: "namespace", FieldRef: &v1.ObjectFieldSelector{APIVersion: "v1", FieldPath: "metadata.namespace"}},
			}}},
		},
	}}}
}
