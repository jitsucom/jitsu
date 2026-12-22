package main

import (
	"encoding/json"
	"testing"

	v1 "k8s.io/api/core/v1"
)

// syncPodVariants builds every sync Pod shape (each task type, manual and cron, schema-refresh discover) from cfg.
func syncPodVariants(cfg *Config) map[string]v1.PodTemplateSpec {
	pods := map[string]v1.PodTemplateSpec{}
	for _, taskType := range []string{"spec", "check", "discover", "read"} {
		for _, cron := range []bool{false, true} {
			for _, schemaChanges := range []string{"", "fields"} {
				opts, _ := json.Marshal(map[string]string{"schemaChanges": schemaChanges})
				pc := PodCtx{TaskType: taskType, Cron: cron, Inline: &InlinePayload{Package: "test", Version: "latest", Options: opts}}
				pods[taskType+"/cron="+map[bool]string{false: "no", true: "yes"}[cron]+"/schema="+schemaChanges] = buildSyncPodTemplate(cfg, pc, "config")
			}
		}
	}
	return pods
}

func hasTokenVolume(pod v1.PodTemplateSpec) bool {
	for _, vol := range pod.Spec.Volumes {
		if vol.Name == serviceAccountTokenVolumeName {
			return true
		}
	}
	return false
}

// JITSU-368: Pods that never call the Kubernetes API run as an identity with no Role; only read Pods, which hold the
// sync Lease, run as the account with Lease permissions.
func TestOnlyReadPodsRunAsTheLeaseAccount(t *testing.T) {
	cfg := reverseTestConfig()
	cfg.PreflightServiceAccount = "sync-preflight"
	for name, pod := range syncPodVariants(cfg) {
		want := "sync-preflight"
		if isRead(name) {
			want = cfg.PodsServiceAccount
		}
		if got := pod.Spec.ServiceAccountName; got != want {
			t.Errorf("%s: runs as %q, want %q", name, got, want)
		}
		// A Pod that mounts a token must be one that runs as the Lease account.
		if hasTokenVolume(pod) && pod.Spec.ServiceAccountName != cfg.PodsServiceAccount {
			t.Errorf("%s: mounts a token while running as %q", name, pod.Spec.ServiceAccountName)
		}
	}
	if cfg.PodsServiceAccount == "" || cfg.PodsServiceAccount == "sync-preflight" {
		t.Fatalf("test config must use a distinct Lease account, got %q", cfg.PodsServiceAccount)
	}
}

// Until the preflight account is configured, every Pod keeps today's identity.
func TestPreflightServiceAccountFallsBackWhenUnset(t *testing.T) {
	cfg := reverseTestConfig()
	cfg.PreflightServiceAccount = ""
	for name, pod := range syncPodVariants(cfg) {
		if got := pod.Spec.ServiceAccountName; got != cfg.PodsServiceAccount {
			t.Errorf("%s: runs as %q, want the unchanged %q", name, got, cfg.PodsServiceAccount)
		}
	}
}

func TestPreflightServiceAccountMustDifferFromReverseRunner(t *testing.T) {
	for _, tc := range []struct {
		name                  string
		reverse               bool
		pods, preflight, retl string
		wantErr               bool
	}{
		{name: "dedicated accounts", reverse: true, pods: "sync-pod", preflight: "sync-preflight", retl: "retl-runner"},
		{name: "preflight is the runner account", reverse: true, pods: "sync-pod", preflight: "retl-runner", retl: "retl-runner", wantErr: true},
		{name: "preflight is the runner fallback", reverse: true, pods: "sync-pod", preflight: "sync-pod", retl: ""},
		{name: "runner falls back to pods, preflight separate", reverse: true, pods: "sync-pod", preflight: "sync-preflight", retl: ""},
		{name: "preflight unset", reverse: true, pods: "sync-pod", preflight: "", retl: "sync-pod"},
		{name: "reverse disabled", reverse: false, pods: "sync-pod", preflight: "retl-runner", retl: "retl-runner"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := &Config{ReverseEnabled: tc.reverse, PodsServiceAccount: tc.pods, PreflightServiceAccount: tc.preflight, ReverseServiceAccount: tc.retl}
			err := cfg.validatePreflightServiceAccount()
			if (err != nil) != tc.wantErr {
				t.Fatalf("validatePreflightServiceAccount() = %v, wantErr %v", err, tc.wantErr)
			}
		})
	}
}
