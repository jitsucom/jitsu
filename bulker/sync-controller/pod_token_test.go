package main

import (
	"encoding/json"
	"strings"
	"testing"

	v1 "k8s.io/api/core/v1"
)

// The path the sidecar reads its token and CA from (bulker/sync-sidecar/lease.go leaseSAPath).
const sidecarServiceAccountPath = "/var/run/secrets/kubernetes.io/serviceaccount"

// tokenPodVariants builds every container combination a sync pod can have:
// each task type, manual and cron, fast shutdown, schema-refresh discover, extra CA.
func tokenPodVariants() map[string]v1.PodTemplateSpec {
	pods := map[string]v1.PodTemplateSpec{}
	for _, taskType := range []string{"spec", "check", "discover", "read"} {
		for _, cron := range []bool{false, true} {
			for _, schemaChanges := range []string{"", "fields"} {
				for _, extraCA := range []string{"", "local-ca"} {
					cfg := reverseTestConfig()
					cfg.SyncFastShutdownIDs = "*"
					cfg.ExtraCAConfigMap = extraCA
					opts, _ := json.Marshal(map[string]string{"schemaChanges": schemaChanges})
					pc := PodCtx{TaskType: taskType, Cron: cron, Inline: &InlinePayload{Package: "test", Version: "latest", Options: opts}}
					name := taskType
					if cron {
						name += "/cron"
					}
					if schemaChanges != "" {
						name += "/schema-" + schemaChanges
					}
					if extraCA != "" {
						name += "/extra-ca"
					}
					pods[name] = buildSyncPodTemplate(cfg, pc, "config")
				}
			}
		}
	}
	return pods
}

// isRead reports whether a variant name from tokenPodVariants is a read Pod.
func isRead(name string) bool {
	return strings.SplitN(name, "/", 2)[0] == "read"
}

func allContainers(pod v1.PodTemplateSpec) []v1.Container {
	return append(append([]v1.Container{}, pod.Spec.InitContainers...), pod.Spec.Containers...)
}

func mountsToken(c v1.Container) bool {
	for _, m := range c.VolumeMounts {
		if m.Name == serviceAccountTokenVolumeName || m.MountPath == sidecarServiceAccountPath {
			return true
		}
	}
	return false
}

func TestSyncPodDoesNotAutomountServiceAccountToken(t *testing.T) {
	for name, pod := range tokenPodVariants() {
		if pod.Spec.AutomountServiceAccountToken == nil || *pod.Spec.AutomountServiceAccountToken {
			t.Errorf("%s: the pod must set automountServiceAccountToken=false, or Kubernetes mounts the token into the connector", name)
		}
	}
}

func TestOnlySidecarContainersMountServiceAccountToken(t *testing.T) {
	sidecarImage := reverseTestConfig().SidecarImage
	for name, pod := range tokenPodVariants() {
		for _, c := range allContainers(pod) {
			// Only read Pods call the Kubernetes API (lease acquire, renew, release).
			wants := isRead(name) && (c.Name == "admission" || c.Name == "sidecar")
			if got := mountsToken(c); got != wants {
				t.Errorf("%s: container %q token mount = %t, want %t", name, c.Name, got, wants)
			}
			if mountsToken(c) && c.Image != sidecarImage {
				t.Errorf("%s: container %q mounts the token but runs %q, not the sidecar image", name, c.Name, c.Image)
			}
			for _, m := range c.VolumeMounts {
				if m.Name == serviceAccountTokenVolumeName && (m.MountPath != sidecarServiceAccountPath || !m.ReadOnly) {
					t.Errorf("%s: container %q mounts the token at %q readOnly=%t, want %q read-only", name, c.Name, m.MountPath, m.ReadOnly, sidecarServiceAccountPath)
				}
			}
		}
	}
}

func TestConnectorContainersHaveNoServiceAccountToken(t *testing.T) {
	sidecarImage := reverseTestConfig().SidecarImage
	for name, pod := range tokenPodVariants() {
		connectors := 0
		for _, c := range allContainers(pod) {
			if c.Image == sidecarImage || c.Name == "pipes-init" {
				continue
			}
			connectors++
			if mountsToken(c) {
				t.Errorf("%s: connector container %q (%s) can read the ServiceAccount token", name, c.Name, c.Image)
			}
		}
		if connectors == 0 {
			t.Errorf("%s: no connector container found; the test is not checking anything", name)
		}
	}
}

// The projected volume must reproduce the automounted one: same files, the
// default audience, and lifetime 3607 so the API server extends it as it
// extends the automounted token. The sidecar reads the token once per run.
func TestServiceAccountTokenVolumeMatchesTheAutomountedOne(t *testing.T) {
	for name, pod := range tokenPodVariants() {
		var vols []v1.Volume
		for _, v := range pod.Spec.Volumes {
			if v.Name == serviceAccountTokenVolumeName {
				vols = append(vols, v)
			}
		}
		if !isRead(name) {
			if len(vols) != 0 {
				t.Errorf("%s: spec/check/discover Pods use no Kubernetes API and must get no token volume, got %d", name, len(vols))
			}
			continue
		}
		if len(vols) != 1 || vols[0].Projected == nil {
			t.Fatalf("%s: want exactly one projected %q volume, got %d", name, serviceAccountTokenVolumeName, len(vols))
		}
		files := map[string]bool{}
		for _, src := range vols[0].Projected.Sources {
			switch {
			case src.ServiceAccountToken != nil:
				tok := src.ServiceAccountToken
				if tok.Path != "token" || tok.Audience != "" || tok.ExpirationSeconds == nil || *tok.ExpirationSeconds != 3607 {
					t.Errorf("%s: token projection = path %q audience %q expiration %v, want token, default audience, 3607", name, tok.Path, tok.Audience, tok.ExpirationSeconds)
				}
				files["token"] = true
			case src.ConfigMap != nil:
				if src.ConfigMap.Name != "kube-root-ca.crt" || len(src.ConfigMap.Items) != 1 || src.ConfigMap.Items[0].Key != "ca.crt" || src.ConfigMap.Items[0].Path != "ca.crt" {
					t.Errorf("%s: CA projection = %+v, want kube-root-ca.crt ca.crt", name, src.ConfigMap)
				}
				files["ca.crt"] = true
			case src.DownwardAPI != nil:
				if len(src.DownwardAPI.Items) != 1 || src.DownwardAPI.Items[0].Path != "namespace" || src.DownwardAPI.Items[0].FieldRef == nil || src.DownwardAPI.Items[0].FieldRef.FieldPath != "metadata.namespace" {
					t.Errorf("%s: namespace projection = %+v", name, src.DownwardAPI)
				}
				files["namespace"] = true
			}
		}
		if len(files) != 3 {
			t.Errorf("%s: projected files = %v, want token, ca.crt and namespace", name, files)
		}
	}
}

// Every container that mounts the token must have the volume in its Pod,
// or Kubernetes rejects the Pod.
func TestEveryTokenMountHasItsVolume(t *testing.T) {
	for name, pod := range tokenPodVariants() {
		hasVolume := false
		for _, v := range pod.Spec.Volumes {
			hasVolume = hasVolume || v.Name == serviceAccountTokenVolumeName
		}
		for _, c := range allContainers(pod) {
			if mountsToken(c) && !hasVolume {
				t.Errorf("%s: container %q mounts %q but the Pod has no such volume", name, c.Name, serviceAccountTokenVolumeName)
			}
		}
	}
}

func TestReadPodsStillMountTheToken(t *testing.T) {
	reads := 0
	for name, pod := range tokenPodVariants() {
		if !isRead(name) {
			continue
		}
		reads++
		mounted := map[string]bool{}
		for _, c := range allContainers(pod) {
			if mountsToken(c) {
				mounted[c.Name] = true
			}
		}
		if !mounted["admission"] || !mounted["sidecar"] {
			t.Errorf("%s: read Pods need the token in admission and sidecar for the lease, got %v", name, mounted)
		}
	}
	if reads == 0 {
		t.Fatal("no read variants; the test is not checking anything")
	}
}
