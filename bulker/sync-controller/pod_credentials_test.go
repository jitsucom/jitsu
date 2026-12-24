package main

import (
	"bytes"
	"context"
	"encoding/json"
	"maps"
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
	cfg.ClickhouseUsername = "marker-ch-user"
	cfg.ClickhousePassword = "marker-ch"
	cfg.ConsoleURL = "http://console"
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
					"sidecar/CLICKHOUSE_USERNAME": "SYNCCTL_CLICKHOUSE_USERNAME",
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
						optional := c.Name == "load-catalog-state" || c.Name == "oauth-refresh" || env.Name == "AWS_ACCESS_KEY_ID" || env.Name == "AWS_SECRET_ACCESS_KEY"
						if ref.Name != cfg.SyncRuntimeSecret || (ref.Optional != nil && *ref.Optional) != optional || env.Value != "" {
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
	for _, tc := range []struct {
		url, username, password            string
		usernameOptional, passwordOptional bool
	}{
		{"", "marker-ch-user", "marker-ch", false, false},
		// New pods must see both keys even if they were absent at startup.
		{"", "", "", true, true},
		{"", "marker-ch-user", "", false, true},
		{"", "", "marker-ch", true, false},
		{"https://host/db", "", "", true, true},
		{"https://host/db", "", "marker-ch", true, false},
		// A runtime URL may supply a username after the controller renders the pod.
		{"https://host/db", "marker-ch-user", "marker-ch", true, false},
		{"https://user@host/db", "marker-ch-user", "marker-ch", true, false},
		{"https://:marker-password@host/db", "marker-ch-user", "marker-ch", true, true},
		{"https://user:marker-password@host/db", "marker-ch-user", "marker-ch", true, true},
	} {
		cfg.ClickhouseURL = tc.url
		cfg.ClickhouseUsername = tc.username
		cfg.ClickhousePassword = tc.password
		pod = buildSyncPodTemplate(cfg, pc, "job-config")
		assertNoInlineCredentials(t, pod)
		got := map[string]bool{}
		for _, e := range container(t, pod.Spec, "sidecar").Env {
			if (e.Name == "CLICKHOUSE_USERNAME" || e.Name == "CLICKHOUSE_PASSWORD") && e.ValueFrom != nil && e.ValueFrom.SecretKeyRef != nil {
				ref := e.ValueFrom.SecretKeyRef
				got[e.Name] = ref.Optional != nil && *ref.Optional
			}
		}
		want := map[string]bool{"CLICKHOUSE_USERNAME": tc.usernameOptional, "CLICKHOUSE_PASSWORD": tc.passwordOptional}
		if !maps.Equal(got, want) {
			t.Errorf("optional ClickHouse references = %v, want %v", got, want)
		}
	}
	cfg.ClickhouseURL = "marker-ch-url"
	cfg.ClickhouseUsername = ""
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
		refs["sidecar/CLICKHOUSE_URL"] != "SYNCCTL_CLICKHOUSE_URL" || refs["sidecar/CLICKHOUSE_USERNAME"] != "SYNCCTL_CLICKHOUSE_USERNAME" || refs["sidecar/CLICKHOUSE_PASSWORD"] != "SYNCCTL_CLICKHOUSE_PASSWORD" {
		t.Errorf("unexpected references for overrides and empty credentials: %v", refs)
	}

	cfg.SyncRuntimeSecret = ""
	cfg.ClickhouseUsername = "$(CLICKHOUSE_DATABASE)"
	legacy := buildSyncPodTemplate(cfg, pc, "job-config")
	sidecar := container(t, legacy.Spec, "sidecar")
	for key, value := range map[string]string{"DATABASE_URL": cfg.SidecarDatabaseURL, "CLICKHOUSE_URL": cfg.ClickhouseURL, "CLICKHOUSE_USERNAME": cfg.ClickhouseUsername, "AWS_SECRET_ACCESS_KEY": "marker-key"} {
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
	cfg.ClickhouseUsername = "marker-rotated-user"
	cfg.ClickhousePassword = "marker-rotated-password"
	if hash != ctl.configHash(entry) {
		t.Fatal("rotating a referenced value should not change the template")
	}
}

func TestSyncRuntimeQuotaTokenRequiredWithEndpoint(t *testing.T) {
	cfg := credentialTestConfig(t)
	pc := PodCtx{TaskType: "read", Inline: &InlinePayload{Package: "airbyte/source-test", Version: "1"}}
	for _, url := range []string{"", "http://console"} {
		cfg.ConsoleURL = url
		if url != "" {
			cfg.ConsoleToken = ""
		}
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
