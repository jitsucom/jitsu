package main

import (
	"context"
	"encoding/json"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jitsucom/bulker/jitsubase/appbase"
	"k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	batchv1 "k8s.io/api/batch/v1"
)

const hex64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// Review P1: policies must judge the repository Kubernetes pulls, not the raw package string.
func TestConnectorRepository(t *testing.T) {
	ok := []struct{ pkg, ver, repo string }{
		{"airbyte/source-file", "0.6.3", "airbyte/source-file"},
		{"docker.io/airbyte/source-file", "latest", "airbyte/source-file"},
		{"index.docker.io/airbyte/source-rss", "1.0", "airbyte/source-rss"},
		{"gcr.io/linear-public-registry/linear-airbyte-source", "latest", "gcr.io/linear-public-registry/linear-airbyte-source"},
	}
	for _, tc := range ok {
		repo, err := connectorRepository(tc.pkg, tc.ver)
		if err != nil || repo != tc.repo {
			t.Errorf("%s:%s: got %q, %v; want %q", tc.pkg, tc.ver, repo, err, tc.repo)
		}
	}
	bad := []struct{ pkg, ver string }{
		{"airbyte/source-declarative-manifest@sha256", hex64}, // digest smuggled through package + version
		{"airbyte/source-file:0.6.3", "x"},                    // tag inside the package
		{"Airbyte/Source-File", "1"},                          // not a valid repository name
		{"airbyte/source-file", ""},                           // no tag
		{"airbyte/source-file", "1 2"},
	}
	for _, tc := range bad {
		if repo, err := connectorRepository(tc.pkg, tc.ver); err == nil {
			t.Errorf("%q:%q accepted as %q", tc.pkg, tc.ver, repo)
		}
	}
}

func TestPolicyClosesReferenceBypasses(t *testing.T) {
	cfg := &Config{SyncAllowedImagePrefixes: "airbyte/,jitsucom/", SyncDeniedImages: testDeniedImages}
	cases := []struct{ pkg, ver, want string }{
		{"airbyte/source-declarative-manifest@sha256", hex64, invalidImageRefusal},
		{"docker.io/airbyte/source-declarative-manifest", "6.0.0", deniedImageRefusal},
		{"airbyte/source-postgres", "3.6.15", ""},
	}
	for _, tc := range cases {
		if got, detail := cfg.connectorPolicyRefusal(tc.pkg, tc.ver, nil, false); got != tc.want {
			t.Errorf("%s:%s: refusal %q (%s), want %q", tc.pkg, tc.ver, got, detail, tc.want)
		}
	}
	// The local-storage check also runs on the parsed repository, so a Docker Hub-qualified name is caught.
	local := json.RawMessage(`{"provider":{"storage":"local"}}`)
	open := &Config{} // no image policies at all
	if got, _ := open.connectorPolicyRefusal("docker.io/airbyte/source-file", "0.6.3", local, true); got != localStorageRefusal {
		t.Errorf("qualified source-file with local storage: refusal %q", got)
	}
	// And CreatePod builds nothing for the digest bypass, for any task type.
	client := fake.NewClientset()
	rc := reverseTestConfig()
	rc.SyncAllowedImagePrefixes, rc.SyncDeniedImages = cfg.SyncAllowedImagePrefixes, cfg.SyncDeniedImages
	runner := &JobRunner{Service: appbase.NewServiceBase("test"), config: rc, namespace: "default", clientset: client, taskStatusCh: make(chan *TaskStatus, 1)}
	for _, task := range []string{"spec", "check", "discover", "read"} {
		st := runner.CreatePod(PodCtx{TaskType: task, Inline: &InlinePayload{Package: "airbyte/source-declarative-manifest@sha256", Version: hex64, Source: json.RawMessage(`{"credentials":{}}`)}})
		if st.Status != StatusCreateFailed || st.Error != invalidImageRefusal {
			t.Fatalf("%s: status %q error %q", task, st.Status, st.Error)
		}
		<-runner.taskStatusCh
	}
	if len(client.Actions()) != 0 {
		t.Fatal("digest bypass created a pod or secret")
	}
}

// Review P1: read provider.storage with the exact keys the Python connector reads.
func TestStorageKeysAreCaseSensitiveLikeTheConnector(t *testing.T) {
	cases := []struct {
		name, credentials string
		refused           bool
	}{
		{"exact local with a case-variant decoy", `{"provider":{"storage":"local","Storage":"HTTPS"}}`, true},
		{"decoy first, exact local last", `{"provider":{"STORAGE":"HTTPS","storage":"local"}}`, true},
		{"exact provider with a case-variant decoy", `{"provider":{"storage":"local"},"Provider":{"storage":"HTTPS"}}`, true},
		{"duplicate exact key: last wins, as in Python", `{"provider":{"storage":"HTTPS","storage":"local"}}`, true},
		{"duplicate exact key ending in HTTPS", `{"provider":{"storage":"local","storage":"HTTPS"}}`, false},
		{"only a case-variant key: the connector has no storage", `{"provider":{"Storage":"local"}}`, false},
		{"storage is not a string", `{"provider":{"storage":1}}`, false},
		{"provider is null", `{"provider":null}`, false},
	}
	for _, tc := range cases {
		got := sourceConfigRefusal("airbyte/source-file", json.RawMessage(tc.credentials))
		if (got != "") != tc.refused {
			t.Errorf("%s: refused=%v, want %v", tc.name, got != "", tc.refused)
		}
	}
}

// Review P2: a policy refusal must not be cached in source_spec.
func TestSpecErrorCacheable(t *testing.T) {
	for refusal := range policyRefusals {
		if specErrorCacheable(&TaskStatus{Status: StatusCreateFailed, Error: refusal}) {
			t.Errorf("policy refusal %q would be cached", refusal)
		}
	}
	if !specErrorCacheable(&TaskStatus{Status: StatusFailed, Error: "image pull back-off"}) {
		t.Error("an ordinary spec failure is no longer cached")
	}
	if specErrorCacheable(&TaskStatus{Status: StatusRunning}) {
		t.Error("a running spec is cached as an error")
	}
}

type loadedRepository struct {
	testRepository
	changes     chan bool
	lastSuccess time.Time
}

func (r loadedRepository) Loaded() bool                { return true }
func (r loadedRepository) ChangesChannel() <-chan bool { return r.changes }
func (r loadedRepository) LastSuccess() time.Time {
	if r.lastSuccess.IsZero() {
		return time.Now()
	}
	return r.lastSuccess
}

// Review P2: a failed CronJob delete is retried without a change to the syncs export.
func TestStartRetriesFailedCronJobDelete(t *testing.T) {
	saved := cronReconcileInterval
	cronReconcileInterval = 50 * time.Millisecond
	defer func() { cronReconcileInterval = saved }()

	client := fake.NewClientset()
	cfg := reverseTestConfig()
	cfg.SyncDeniedImages = testDeniedImages
	entry := &SyncEntry{ID: "blocked", Schedule: "0 * * * *", Timezone: "Etc/UTC", Source: SyncSourceConfig{Package: "airbyte/source-rss", Version: "1"}}
	existing := &batchv1.CronJob{ObjectMeta: metav1.ObjectMeta{Name: cronJobName(entry.ID), Namespace: "default", Labels: map[string]string{labelManagedBy: managedByValue, labelSyncID: entry.ID}}}
	if _, err := client.BatchV1().CronJobs("default").Create(context.Background(), existing, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	var deletes atomic.Int32
	client.PrependReactor("delete", "cronjobs", func(k8stesting.Action) (bool, runtime.Object, error) {
		if deletes.Add(1) == 1 {
			return true, nil, fmt.Errorf("transient API error")
		}
		return false, nil, nil
	})
	ctl := &CronJobController{Service: appbase.NewServiceBase("test"), config: cfg, clientset: client, closed: make(chan struct{}),
		repo: loadedRepository{testRepository: testRepository{data: &SyncsData{Syncs: []*SyncEntry{entry}}}, changes: make(chan bool)}}
	ctl.Start()
	defer close(ctl.closed)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := client.BatchV1().CronJobs("default").Get(context.Background(), existing.Name, metav1.GetOptions{}); errors.IsNotFound(err) {
			if deletes.Load() < 2 {
				t.Fatalf("deleted without a retry (%d delete calls)", deletes.Load())
			}
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("blocked CronJob still present after %d delete attempts and no export change", deletes.Load())
}

// Review round 2, P1: policy entries keep working in every valid spelling of a Docker Hub repository.
func TestPolicyMatchesEveryDockerHubSpelling(t *testing.T) {
	allow := []struct {
		prefixes, pkg string
		allowed       bool
	}{
		{"docker.io/airbyte/", "airbyte/source-postgres", true},
		{"docker.io/airbyte/", "docker.io/airbyte/source-postgres", true},
		{"index.docker.io/airbyte/", "airbyte/source-postgres", true},
		{"airbyte/", "docker.io/airbyte/source-postgres", true},
		{"docker.io/", "alpine", true},
		{"library/", "alpine", true},
		{"airbyte/", "evil.example/airbyte/source-github", false}, // another registry never matches by path alone
		{"docker.io/", "gcr.io/org/repo", false},
		{"gcr.io/linear-public-registry/linear-airbyte-source", "gcr.io/linear-public-registry/linear-airbyte-source", true},
		{"linear-public-registry/", "gcr.io/linear-public-registry/linear-airbyte-source", false},
	}
	for _, tc := range allow {
		cfg := &Config{SyncAllowedImagePrefixes: tc.prefixes}
		got, detail := cfg.connectorPolicyRefusal(tc.pkg, "1.0", nil, false)
		if (got == "") != tc.allowed {
			t.Errorf("allowlist %q, image %q: refusal %q (%s), want allowed=%v", tc.prefixes, tc.pkg, got, detail, tc.allowed)
		}
	}
	deny := []struct {
		entry, pkg string
		denied     bool
	}{
		{"docker.io/library/alpine", "alpine", true},
		{"library/alpine", "alpine", true},
		{"alpine", "docker.io/library/alpine", true},
		{"index.docker.io/library/alpine", "alpine", true},
		{"docker.io/airbyte/source-file", "airbyte/source-file", true},
		{"airbyte/source-file:0.6.3", "airbyte/source-file", true}, // a tag on an entry is ignored
		{"airbyte/source-file", "airbyte/source-file-v2", false},
		{"gcr.io/linear-public-registry/linear-airbyte-source", "gcr.io/linear-public-registry/linear-airbyte-source", true},
		{"linear-public-registry/linear-airbyte-source", "gcr.io/linear-public-registry/linear-airbyte-source", false}, // other registry
	}
	for _, tc := range deny {
		cfg := &Config{SyncDeniedImages: tc.entry}
		got, _ := cfg.connectorPolicyRefusal(tc.pkg, "1.0", nil, false)
		if (got == deniedImageRefusal) != tc.denied {
			t.Errorf("deny %q, image %q: refusal %q, want denied=%v", tc.entry, tc.pkg, got, tc.denied)
		}
	}
}

// Review round 2, P2: a replica whose syncs export is stale must not restore a CronJob from old data.
func TestPeriodicReconcileNeedsAFreshExport(t *testing.T) {
	saved := cronReconcileInterval
	cronReconcileInterval = 30 * time.Millisecond
	defer func() { cronReconcileInterval = saved }()
	for _, tc := range []struct {
		name        string
		lastSuccess time.Time
		recreated   bool
	}{
		{"stale export", time.Now().Add(-time.Hour), false},
		{"fresh export (control)", time.Time{}, true},
	} {
		client := fake.NewClientset()
		cfg := reverseTestConfig()
		entry := &SyncEntry{ID: "kept", Schedule: "0 * * * *", Timezone: "Etc/UTC", Source: SyncSourceConfig{Package: "airbyte/source-postgres", Version: "1"}}
		ctl := &CronJobController{Service: appbase.NewServiceBase("test"), config: cfg, clientset: client, closed: make(chan struct{}),
			repo: loadedRepository{testRepository: testRepository{data: &SyncsData{Syncs: []*SyncEntry{entry}}}, changes: make(chan bool), lastSuccess: tc.lastSuccess}}
		ctl.Start()
		name := cronJobName(entry.ID)
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) { // the startup reconcile always runs
			if _, err := client.BatchV1().CronJobs("default").Get(context.Background(), name, metav1.GetOptions{}); err == nil {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		// Another replica removes the CronJob (the sync was deleted); this replica's export does not know yet.
		if err := client.BatchV1().CronJobs("default").Delete(context.Background(), name, metav1.DeleteOptions{}); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		time.Sleep(10 * cronReconcileInterval)
		_, err := client.BatchV1().CronJobs("default").Get(context.Background(), name, metav1.GetOptions{})
		close(ctl.closed)
		if recreated := err == nil; recreated != tc.recreated {
			t.Errorf("%s: recreated=%v, want %v", tc.name, recreated, tc.recreated)
		}
	}
}

// Review round 3, P1: the inline wrapper's credentials are read with the exact key the sidecar reads.
func TestInlineCredentialsReadLikeTheSidecar(t *testing.T) {
	cfg := &Config{}
	cases := []struct {
		name, wrapper string
		refused       bool
	}{
		{"exact local, decoy Credentials HTTPS", `{"credentials":{"provider":{"storage":"local"}},"Credentials":{"provider":{"storage":"HTTPS"}}}`, true},
		{"decoy first, exact local last", `{"CREDENTIALS":{"provider":{"storage":"HTTPS"}},"credentials":{"provider":{"storage":"local"}}}`, true},
		{"duplicate exact key: last wins, as in the sidecar", `{"credentials":{"provider":{"storage":"HTTPS"}},"credentials":{"provider":{"storage":"local"}}}`, true},
		{"only a case-variant key: the sidecar passes no credentials", `{"Credentials":{"provider":{"storage":"local"}}}`, false},
		{"plain HTTPS", `{"credentials":{"provider":{"storage":"HTTPS"}}}`, false},
	}
	for _, tc := range cases {
		pc := PodCtx{TaskType: "check", Inline: &InlinePayload{Package: "airbyte/source-file", Version: "0.6.3", Source: json.RawMessage(tc.wrapper)}}
		got, _ := cfg.connectorPolicyRefusal("airbyte/source-file", "0.6.3", pc.sourceCredentials(), true)
		if (got == localStorageRefusal) != tc.refused {
			t.Errorf("%s: refusal %q, want refused=%v", tc.name, got, tc.refused)
		}
	}
	client := fake.NewClientset()
	rc := reverseTestConfig()
	runner := &JobRunner{Service: appbase.NewServiceBase("test"), config: rc, namespace: "default", clientset: client, taskStatusCh: make(chan *TaskStatus, 1)}
	st := runner.CreatePod(PodCtx{TaskType: "check", Inline: &InlinePayload{Package: "airbyte/source-file", Version: "0.6.3",
		Source: json.RawMessage(cases[0].wrapper)}})
	<-runner.taskStatusCh
	if st.Error != localStorageRefusal || len(client.Actions()) != 0 {
		t.Fatalf("decoy wrapper: error %q, %d API actions", st.Error, len(client.Actions()))
	}
}

// Review round 3, P1: a registry host in any letter case names the same repository to every policy.
func TestRegistryHostCaseIsNormalized(t *testing.T) {
	for _, tc := range []struct{ pkg, repo string }{
		{"DOCKER.IO/airbyte/source-file", "airbyte/source-file"},
		{"Docker.io/airbyte/source-file", "airbyte/source-file"},
		{"Index.Docker.IO/library/alpine", "alpine"},
		{"GCR.IO/linear-public-registry/linear-airbyte-source", "gcr.io/linear-public-registry/linear-airbyte-source"},
	} {
		if repo, err := connectorRepository(tc.pkg, "1.0"); err != nil || repo != tc.repo {
			t.Errorf("%s: got %q, %v; want %q", tc.pkg, repo, err, tc.repo)
		}
	}
	deny := &Config{SyncDeniedImages: "airbyte/source-file"}
	for _, pkg := range []string{"DOCKER.IO/airbyte/source-file", "Docker.io/airbyte/source-file", "INDEX.DOCKER.IO/airbyte/source-file"} {
		if got, _ := deny.connectorPolicyRefusal(pkg, "0.6.3", nil, false); got != deniedImageRefusal {
			t.Errorf("deny list missed %s: refusal %q", pkg, got)
		}
	}
	allow := &Config{SyncAllowedImagePrefixes: "airbyte/,gcr.io/linear-public-registry/linear-airbyte-source"}
	for _, pkg := range []string{"DOCKER.IO/airbyte/source-postgres", "GCR.IO/linear-public-registry/linear-airbyte-source"} {
		if got, detail := allow.connectorPolicyRefusal(pkg, "1.0", nil, false); got != "" {
			t.Errorf("allowlist refused %s: %s", pkg, detail)
		}
	}
	// A mixed-case host must not turn a digest reference into an accepted one.
	if _, err := parseConnectorReference("DOCKER.IO/airbyte/source-file@sha256", hex64); err == nil {
		t.Error("mixed-case host with a digest was accepted")
	}
}
