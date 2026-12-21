package main

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/jitsucom/bulker/jitsubase/appbase"
	"k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

func TestSourceConfigRefusal(t *testing.T) {
	cases := []struct {
		name        string
		pkg         string
		credentials string
		refused     bool
	}{
		{"local", "airbyte/source-file", `{"provider":{"storage":"local"},"url":"/proc/self/environ"}`, true},
		{"mixed case", "airbyte/source-file", `{"provider":{"storage":"Local"}}`, true},
		{"padded upper case", "airbyte/source-file", `{"provider":{"storage":"  LOCAL "}}`, true},
		{"unicode escape", "airbyte/source-file", `{"provider":{"storage":"loc\u0061l"}}`, true},
		{"double encoded", "airbyte/source-file", `"{\"provider\":{\"storage\":\"local\"}}"`, true},
		{"variant package", "airbyte/source-file-secure", `{"provider":{"storage":"local"}}`, true},
		{"https", "airbyte/source-file", `{"provider":{"storage":"HTTPS"},"url":"https://example.com/a.csv"}`, false},
		{"scp", "airbyte/source-file", `{"provider":{"storage":"SCP","host":"example.com"}}`, false},
		{"sftp", "airbyte/source-file", `{"provider":{"storage":"SFTP","host":"example.com"}}`, false},
		{"no provider", "airbyte/source-file", `{"url":"https://example.com/a.csv"}`, false},
		{"no credentials", "airbyte/source-file", ``, false},
		{"malformed", "airbyte/source-file", `{"provider":`, false},
		{"other connector", "airbyte/source-postgres", `{"provider":{"storage":"local"}}`, false},
	}
	for _, tc := range cases {
		got := sourceConfigRefusal(tc.pkg, json.RawMessage(tc.credentials))
		if (got != "") != tc.refused {
			t.Errorf("%s: refused=%v (reason %q), want refused=%v", tc.name, got != "", got, tc.refused)
		}
	}
}

func sourceWrapper(t *testing.T, storage string) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(SyncSourceConfig{
		Package:     "airbyte/source-file",
		Version:     "0.6.3",
		Credentials: json.RawMessage(`{"provider":{"storage":"` + storage + `"},"url":"/proc/self/environ"}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestLocalStorageTaskCreatesNoResources(t *testing.T) {
	client := fake.NewClientset()
	cfg := reverseTestConfig()
	cfg.SyncAllowedImagePrefixes = "airbyte/,jitsucom/"
	runner := &JobRunner{Service: appbase.NewServiceBase("test"), config: cfg, namespace: "default", clientset: client, taskStatusCh: make(chan *TaskStatus, 1)}
	for _, task := range []string{"check", "discover", "read"} {
		status := runner.CreatePod(PodCtx{TaskType: task, Inline: &InlinePayload{Package: "airbyte/source-file", Version: "0.6.3", Source: sourceWrapper(t, "local")}})
		if status.Status != StatusCreateFailed || status.Error != localStorageRefusal {
			t.Fatalf("%s with local storage: status %q error %q", task, status.Status, status.Error)
		}
		<-runner.taskStatusCh
	}
	// A manual run of a stored sync carries the config in Entry, not Inline.
	entry := &SyncEntry{ID: "stored", Source: SyncSourceConfig{Package: "airbyte/source-file", Version: "0.6.3", Credentials: json.RawMessage(`{"provider":{"storage":"local"}}`)}}
	status := runner.CreatePod(PodCtx{TaskType: "read", SyncID: entry.ID, Entry: entry})
	if status.Status != StatusCreateFailed || status.Error != localStorageRefusal {
		t.Fatalf("stored local sync: status %q error %q", status.Status, status.Error)
	}
	<-runner.taskStatusCh
	if len(client.Actions()) != 0 {
		t.Fatal("refused local storage created a pod or secret")
	}
}

func TestHTTPSStorageIsNotRefused(t *testing.T) {
	cfg := &Config{SyncAllowedImagePrefixes: "airbyte/,jitsucom/"}
	pc := PodCtx{TaskType: "check", Inline: &InlinePayload{Package: "airbyte/source-file", Version: "0.6.3", Source: sourceWrapper(t, "HTTPS")}}
	if refusal, detail := cfg.connectorPolicyRefusal("airbyte/source-file", "0.6.3", pc.sourceCredentials(), pc.needsConfigSecret()); refusal != "" {
		t.Fatalf("HTTPS refused: %s", detail)
	}
	// spec carries no source config, so the storage check never applies to it.
	spec := PodCtx{TaskType: "spec", Inline: &InlinePayload{Package: "airbyte/source-file", Version: "0.6.3", Source: sourceWrapper(t, "local")}}
	if refusal, detail := cfg.connectorPolicyRefusal("airbyte/source-file", "0.6.3", spec.sourceCredentials(), spec.needsConfigSecret()); refusal != "" {
		t.Fatalf("spec refused: %s", detail)
	}
}

func TestReconcileDropsLocalStorageScheduleAndRestoresHTTPS(t *testing.T) {
	client := fake.NewClientset()
	cfg := reverseTestConfig()
	entry := &SyncEntry{ID: "files", Schedule: "0 * * * *", Timezone: "Etc/UTC", Source: SyncSourceConfig{
		Package: "airbyte/source-file", Version: "0.6.3", Credentials: json.RawMessage(`{"provider":{"storage":"local"}}`),
	}}
	ctl := &CronJobController{Service: appbase.NewServiceBase("test"), config: cfg, clientset: client, repo: testRepository{data: &SyncsData{Syncs: []*SyncEntry{entry}}}}
	ctl.reconcile()
	if _, err := client.BatchV1().CronJobs("default").Get(context.Background(), cronJobName(entry.ID), metav1.GetOptions{}); !errors.IsNotFound(err) {
		t.Fatalf("local storage schedule got a CronJob: %v", err)
	}
	entry.Source.Credentials = json.RawMessage(`{"provider":{"storage":"HTTPS"}}`)
	ctl.reconcile()
	if _, err := client.BatchV1().CronJobs("default").Get(context.Background(), cronJobName(entry.ID), metav1.GetOptions{}); err != nil {
		t.Fatalf("HTTPS schedule has no CronJob: %v", err)
	}
}

// The list Sahil gave on 21 Dec 2026.
const testDeniedImages = "airbyte/source-declarative-manifest,airbyte/source-file,airbyte/source-file-secure," +
	"airbyte/source-rss,airbyte/source-scaffold-source-http,airbyte/source-python-http-tutorial"

func TestSourceImageDenied(t *testing.T) {
	cases := []struct {
		denied string
		pkg    string
		want   bool
	}{
		{"", "airbyte/source-file", false},
		{testDeniedImages, "airbyte/source-declarative-manifest", true},
		{testDeniedImages, "airbyte/source-file", true},
		{testDeniedImages, "airbyte/source-file-secure", true},
		{testDeniedImages, "airbyte/source-rss", true},
		{testDeniedImages, "airbyte/source-scaffold-source-http", true},
		{testDeniedImages, "airbyte/source-python-http-tutorial", true},
		{testDeniedImages, " Airbyte/Source-File ", true},
		{testDeniedImages, "docker.io/airbyte/source-file", true},
		{testDeniedImages, "index.docker.io/airbyte/source-rss", true},
		{testDeniedImages, "airbyte/source-postgres", false},
		{testDeniedImages, "airbyte/source-file-v2", false}, // exact match: siblings must be listed themselves
		{testDeniedImages, "airbyte/source-fil", false},
		{" , ,", "airbyte/source-file", false},
	}
	for _, tc := range cases {
		cfg := &Config{SyncDeniedImages: tc.denied}
		if got := cfg.sourceImageDenied(tc.pkg); got != tc.want {
			t.Errorf("denied %q, image %q: got %v, want %v", tc.denied, tc.pkg, got, tc.want)
		}
	}
}

func TestDeniedImageCreatesNoResourcesForAnyTask(t *testing.T) {
	client := fake.NewClientset()
	cfg := reverseTestConfig()
	cfg.SyncAllowedImagePrefixes = "airbyte/,jitsucom/"
	cfg.SyncDeniedImages = testDeniedImages
	runner := &JobRunner{Service: appbase.NewServiceBase("test"), config: cfg, namespace: "default", clientset: client, taskStatusCh: make(chan *TaskStatus, 1)}
	// spec included: a denied image must never run, whatever the task.
	for _, task := range []string{"spec", "check", "discover", "read"} {
		status := runner.CreatePod(PodCtx{TaskType: task, Inline: &InlinePayload{Package: "airbyte/source-declarative-manifest", Version: "6.0.0", Source: json.RawMessage(`{"credentials":{}}`)}})
		if status.Status != StatusCreateFailed || status.Error != deniedImageRefusal {
			t.Fatalf("%s: status %q error %q", task, status.Status, status.Error)
		}
		<-runner.taskStatusCh
	}
	if len(client.Actions()) != 0 {
		t.Fatal("denied image created a pod or secret")
	}
}

func TestReconcileDropsDeniedImageSchedule(t *testing.T) {
	client := fake.NewClientset()
	cfg := reverseTestConfig()
	entry := &SyncEntry{ID: "rss", Schedule: "0 * * * *", Timezone: "Etc/UTC", Source: SyncSourceConfig{Package: "airbyte/source-rss", Version: "1"}}
	ctl := &CronJobController{Service: appbase.NewServiceBase("test"), config: cfg, clientset: client, repo: testRepository{data: &SyncsData{Syncs: []*SyncEntry{entry}}}}
	ctl.reconcile()
	if _, err := client.BatchV1().CronJobs("default").Get(context.Background(), cronJobName(entry.ID), metav1.GetOptions{}); err != nil {
		t.Fatalf("schedule missing before the deny list: %v", err)
	}
	cfg.SyncDeniedImages = testDeniedImages
	ctl.reconcile()
	if _, err := client.BatchV1().CronJobs("default").Get(context.Background(), cronJobName(entry.ID), metav1.GetOptions{}); !errors.IsNotFound(err) {
		t.Fatalf("denied image kept its CronJob: %v", err)
	}
}
