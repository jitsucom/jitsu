package main

import (
	"bytes"
	"context"
	"encoding/json"
	"maps"
	"os/exec"
	"slices"
	"testing"

	"github.com/jitsucom/bulker/jitsubase/appbase"
	v1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

func credentialTestConfig(t *testing.T) *Config {
	t.Helper()
	cfg := reverseTestConfig()
	cfg.SyncRuntimeSecret = "sync-runtime"
	cfg.DatabaseURL = "marker-db"
	cfg.ClickhouseHost = "clickhouse"
	cfg.ClickhousePassword = "marker-ch"
	cfg.ConsoleToken = "marker-console"
	cfg.NangoAPIHost = "https://nango.test"
	cfg.NangoSecretKey = "marker-nango"
	cfg.GoogleAdsDeveloperToken = "marker-ads"
	t.Setenv("AWS_ACCESS_KEY_ID", "marker-id")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "marker-key")
	return cfg
}

func assertNoInlineCredentials(t *testing.T, obj any) {
	t.Helper()
	raw, err := json.Marshal(obj)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(raw, []byte("marker-")) {
		t.Fatal("credential was serialized into the workload")
	}
}

func TestSyncRuntimeSecretScope(t *testing.T) {
	cfg := credentialTestConfig(t)
	for _, task := range []string{"spec", "check", "discover", "read"} {
		for _, pkg := range []string{"airbyte/source-google-ads", "airbyte/source-postgres"} {
			t.Run(task+"/"+pkg, func(t *testing.T) {
				pc := PodCtx{TaskType: task, Inline: &InlinePayload{Package: pkg, Version: "1", Options: json.RawMessage(`{"schemaChanges":"fields"}`)}}
				oauth := task != "spec" && pkg == "airbyte/source-google-ads"
				if oauth {
					pc.Inline.Source = json.RawMessage(`{"ID":"source","authorized":true,"Authorized":false}`)
				}
				pod := buildSyncPodTemplate(cfg, pc, "job-config")
				assertNoInlineCredentials(t, pod)
				want := map[string]string{
					"sidecar/DATABASE_URL":        "SYNCCTL_DATABASE_URL",
					"sidecar/CLICKHOUSE_PASSWORD": "SYNCCTL_CLICKHOUSE_PASSWORD",
				}
				if oauth {
					want["oauth-refresh/NANGO_SECRET_KEY"] = "SYNCCTL_NANGO_SECRET_KEY"
					want["oauth-refresh/GOOGLE_ADS_DEVELOPER_TOKEN"] = "SYNCCTL_GOOGLE_ADS_DEVELOPER_TOKEN"
				}
				if task == "read" {
					want["admission/CONSOLE_TOKEN"] = "SYNCCTL_CONSOLE_TOKEN"
					want["load-catalog-state/DATABASE_URL"] = "SYNCCTL_DATABASE_URL"
					want["sidecar/AWS_ACCESS_KEY_ID"] = "AWS_ACCESS_KEY_ID"
					want["sidecar/AWS_SECRET_ACCESS_KEY"] = "AWS_SECRET_ACCESS_KEY"
				}
				got := map[string]string{}
				for _, c := range allContainers(pod) {
					if c.Name == "oauth-refresh" && oauth {
						if id, _ := envValue(c, "FROM_ID"); id != "source" {
							t.Fatal("inline source ID was lost")
						}
					}
					if len(c.EnvFrom) != 0 {
						t.Errorf("%s imports an entire environment", c.Name)
					}
					sawCredential := false
					for _, env := range c.Env {
						switch env.Name {
						case "STARTED_BY", "TASK_ID", "OPTIONS_JSON", "NAMESPACE", "TABLE_NAME_PREFIX", "FUNCTIONS_ENV", "FULL_SYNC":
							if sawCredential {
								t.Errorf("%s/%s can expand an earlier credential", c.Name, env.Name)
							}
						}
						if env.ValueFrom == nil || env.ValueFrom.SecretKeyRef == nil {
							continue
						}
						sawCredential = true
						ref := env.ValueFrom.SecretKeyRef
						initChecksKey := c.Name == "load-catalog-state" || c.Name == "oauth-refresh"
						if ref.Name != cfg.SyncRuntimeSecret || (ref.Optional != nil && *ref.Optional) != initChecksKey || env.Value != "" {
							t.Errorf("incorrect Secret reference for %s/%s", c.Name, env.Name)
						}
						got[c.Name+"/"+env.Name] = ref.Key
					}
				}
				if !maps.Equal(got, want) {
					t.Errorf("credential scope = %v, want %v", got, want)
				}
				for _, v := range pod.Spec.Volumes {
					if v.Secret != nil && v.Secret.SecretName == cfg.SyncRuntimeSecret {
						t.Error("runtime Secret mounted as a volume")
					}
				}
			})
		}
	}
}

func TestSyncRuntimeSecretOverrides(t *testing.T) {
	cfg := credentialTestConfig(t)
	cfg.DatabaseURL = ""
	pc := PodCtx{TaskType: "read", Inline: &InlinePayload{Package: "airbyte/source-test", Version: "1"}}
	pod := buildSyncPodTemplate(cfg, pc, "job-config")
	if ref := cfg.syncDatabaseEnv().ValueFrom; ref == nil || ref.SecretKeyRef == nil || ref.SecretKeyRef.Key != "SYNCCTL_DATABASE_URL" {
		t.Fatal("database reference must remain required even with an empty controller value")
	}
	if v, _ := envValue(container(t, pod.Spec, "sidecar"), "SYNC_RUNTIME_SECRET_ENABLED"); v != "true" {
		t.Fatal("missing runtime check for empty database Secret")
	}
	cfg.SidecarDatabaseURL = "marker-sidecar-db"
	cfg.ClickhouseURL = "marker-ch-url"
	cfg.ClickhousePassword = ""
	pod = buildSyncPodTemplate(cfg, pc, "job-config")
	assertNoInlineCredentials(t, pod)
	refs := map[string]string{}
	for _, c := range allContainers(pod) {
		for _, e := range c.Env {
			if e.ValueFrom != nil && e.ValueFrom.SecretKeyRef != nil {
				refs[c.Name+"/"+e.Name] = e.ValueFrom.SecretKeyRef.Key
			}
		}
	}
	if refs["sidecar/DATABASE_URL"] != "SYNCCTL_SIDECAR_DATABASE_URL" || refs["load-catalog-state/DATABASE_URL"] != "SYNCCTL_SIDECAR_DATABASE_URL" ||
		refs["sidecar/CLICKHOUSE_URL"] != "SYNCCTL_CLICKHOUSE_URL" || refs["sidecar/CLICKHOUSE_PASSWORD"] != "" {
		t.Errorf("unexpected references for overrides and empty credentials: %v", refs)
	}

	cfg.SyncRuntimeSecret = ""
	legacy := buildSyncPodTemplate(cfg, pc, "job-config")
	sidecar := container(t, legacy.Spec, "sidecar")
	for key, value := range map[string]string{"DATABASE_URL": cfg.SidecarDatabaseURL, "CLICKHOUSE_URL": cfg.ClickhouseURL, "AWS_SECRET_ACCESS_KEY": "marker-key"} {
		if got, ok := envValue(sidecar, key); !ok || got != value {
			t.Errorf("legacy %s changed", key)
		}
	}
}

func TestSyncRuntimeSecretReconcilesExistingCronJobs(t *testing.T) {
	cfg := credentialTestConfig(t)
	cfg.SyncRuntimeSecret = ""
	client := fake.NewClientset()
	entry := &SyncEntry{ID: "test", Schedule: "0 * * * *", Timezone: "Etc/UTC", Source: SyncSourceConfig{Package: "airbyte/source-google-ads", Version: "1", Authorized: true}}
	ctl := &CronJobController{Service: appbase.NewServiceBase("test"), config: cfg, clientset: client, repo: testRepository{data: &SyncsData{Syncs: []*SyncEntry{entry}}}}
	ctl.reconcile()
	before := ctl.configHash(entry)
	cfg.SyncRuntimeSecret = "sync-runtime"
	ctl.reconcile()
	job, err := client.BatchV1().CronJobs(cfg.KubernetesNamespace).Get(context.Background(), cronJobName(entry.ID), metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	assertNoInlineCredentials(t, job)
	hash := job.Annotations[annotationConfigHash]
	if hash == before || hash != ctl.configHash(entry) {
		t.Fatal("existing schedule did not switch to Secret references")
	}
	entry.Source.Authorized = false
	if hash == ctl.configHash(entry) {
		t.Fatal("authorization changes must reconcile the shared source Secret")
	}
	// A Job created before an authorization change can mount either config.
	var keys []string
	for _, c := range ctl.buildCronPodTemplate(entry).Spec.InitContainers {
		if c.Name != "oauth-refresh" {
			continue
		}
		for _, e := range c.Env {
			if e.ValueFrom != nil && e.ValueFrom.SecretKeyRef != nil && e.ValueFrom.SecretKeyRef.Optional != nil && *e.ValueFrom.SecretKeyRef.Optional {
				keys = append(keys, e.Name)
			}
		}
	}
	if !slices.Equal(keys, []string{"NANGO_SECRET_KEY", "GOOGLE_ADS_DEVELOPER_TOKEN"}) {
		t.Fatalf("expected optional OAuth keys on a schedule, got %v", keys)
	}
	entry.Source.Authorized = true
	cfg.DatabaseURL = "marker-rotated"
	if hash != ctl.configHash(entry) {
		t.Fatal("rotating a referenced value should not change the template")
	}
}

func TestSyncRuntimeQuotaTokenRequiredWithEndpoint(t *testing.T) {
	cfg := credentialTestConfig(t)
	cfg.ConsoleToken = ""
	pc := PodCtx{TaskType: "read", Inline: &InlinePayload{Package: "airbyte/source-test", Version: "1"}}
	for _, url := range []string{"", "http://console"} {
		cfg.ConsoleURL = url
		pod := buildSyncPodTemplate(cfg, pc, "job-config")
		required := false
		for _, c := range pod.Spec.InitContainers {
			if c.Name != "admission" {
				continue
			}
			for _, e := range c.Env {
				if e.Name == "CONSOLE_TOKEN" && e.ValueFrom != nil && e.ValueFrom.SecretKeyRef != nil {
					ref := e.ValueFrom.SecretKeyRef
					required = ref.Name == cfg.SyncRuntimeSecret && ref.Key == "SYNCCTL_CONSOLE_TOKEN" && (ref.Optional == nil || !*ref.Optional)
				}
			}
		}
		if required != (url != "") {
			t.Errorf("console URL %q, required token reference = %v", url, required)
		}
	}
}

func TestInlineSyncDatabaseURLRemainsLiteral(t *testing.T) {
	cfg := credentialTestConfig(t)
	cfg.SyncRuntimeSecret = ""
	cfg.DatabaseURL = "postgres://test:$(NAMESPACE)$$@example/db"
	cfg.SidecarDatabaseURL = ""
	pc := PodCtx{TaskType: "read", Inline: &InlinePayload{Package: "airbyte/source-test", Version: "1"}}
	pod := buildSyncPodTemplate(cfg, pc, "job-config")
	checked := 0
	for _, c := range allContainers(pod) {
		if c.Name != "sidecar" && c.Name != "load-catalog-state" {
			continue
		}
		checked++
		if got, ok := envValue(c, "DATABASE_URL"); !ok || got != "postgres://test:$$(NAMESPACE)$$$$@example/db" {
			t.Errorf("%s did not escape the literal database URL for Kubernetes", c.Name)
		}
	}
	if checked != 2 {
		t.Fatalf("checked %d database consumers", checked)
	}
}

func TestAdmissionRejectsEmptySecretToken(t *testing.T) {
	cfg := credentialTestConfig(t)
	cfg.ConsoleURL = "http://console"
	for _, cron := range []bool{false, true} {
		pc := PodCtx{TaskType: "read", Cron: cron, Inline: &InlinePayload{Package: "airbyte/source-test", Version: "1"}}
		command := func() []string {
			for _, c := range buildSyncPodTemplate(cfg, pc, "job-config").Spec.InitContainers {
				if c.Name == "admission" {
					return c.Command
				}
			}
			t.Fatal("missing admission container")
			return nil
		}
		direct := []string{"/app/sidecar", "admission"}
		args := command()
		if len(args) < 5 || !slices.Equal(args[len(args)-2:], direct) {
			t.Fatalf("expected guarded admission command, got %q", args)
		}
		// Stand in for the sidecar and verify that the guard forwards the subcommand.
		args[len(args)-2] = "/bin/echo"
		for _, token := range []string{"", "test-value"} {
			cmd := exec.Command(args[0], args[1:]...)
			cmd.Env = []string{"CONSOLE_TOKEN=" + token}
			out, err := cmd.CombinedOutput()
			if token == "" {
				if err == nil || !bytes.Contains(out, []byte("error - CONSOLE_TOKEN must be nonempty")) {
					t.Fatalf("empty token did not stop admission: %v %q", err, out)
				}
			} else if err != nil || string(out) != "admission\n" {
				t.Fatalf("valid token did not reach admission: %v %q", err, out)
			}
		}
		cfg.ConsoleURL = ""
		if !slices.Equal(command(), direct) {
			t.Fatal("unexpected guard without a Console URL")
		}
		cfg.ConsoleURL = "http://console"
		cfg.SyncRuntimeSecret = ""
		if !slices.Equal(command(), direct) {
			t.Fatal("unexpected guard in inline mode")
		}
		cfg.SyncRuntimeSecret = "sync-runtime"
	}
}

func TestMissingSecretKeyDiagnostic(t *testing.T) {
	waiting := func(name, message string) v1.ContainerStatus {
		return v1.ContainerStatus{Name: name, State: v1.ContainerState{Waiting: &v1.ContainerStateWaiting{
			Reason: "CreateContainerConfigError", Message: message,
		}}}
	}
	status := v1.PodStatus{
		InitContainerStatuses: []v1.ContainerStatus{waiting("admission", "couldn't find key SYNCCTL_CONSOLE_TOKEN in Secret ns/runtime")},
		ContainerStatuses:     []v1.ContainerStatus{waiting("sidecar", "unexpected sensitive detail")},
	}
	want := "[admission] CreateContainerConfigError: missing Secret key SYNCCTL_CONSOLE_TOKEN\n[sidecar] CreateContainerConfigError\n"
	if got := accumulatePodStatus(status); got != want {
		t.Errorf("unexpected user-visible diagnostic: %q", got)
	}
}
