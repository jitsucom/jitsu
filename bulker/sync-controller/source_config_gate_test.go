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
	pc := PodCtx{TaskType: "check", Inline: &InlinePayload{Package: "airbyte/source-file", Version: "0.6.3", Source: sourceWrapper(t, "HTTPS")}}
	if refusal := pc.sourceConfigRefusal(); refusal != "" {
		t.Fatalf("HTTPS refused: %s", refusal)
	}
	// spec carries no source config, so it is never refused even for source-file.
	spec := PodCtx{TaskType: "spec", Inline: &InlinePayload{Package: "airbyte/source-file", Version: "0.6.3", Source: sourceWrapper(t, "local")}}
	if refusal := spec.sourceConfigRefusal(); refusal != "" {
		t.Fatalf("spec refused: %s", refusal)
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
