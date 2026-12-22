package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	v1 "k8s.io/api/core/v1"
)

// volumeHoldsDestinationConfig reports whether a Pod volume can contain destinationConfig.json: the destination
// snapshot volume, or a Secret volume that projects that key (the whole per-Pod Secret does).
func volumeHoldsDestinationConfig(vol v1.Volume) bool {
	if vol.Name == destinationConfigVolumeName {
		return true
	}
	if vol.Secret == nil {
		return false
	}
	if len(vol.Secret.Items) == 0 {
		return true
	}
	for _, item := range vol.Secret.Items {
		if item.Key == destinationConfigFile {
			return true
		}
	}
	return false
}

func TestSourceContainersCannotReachDestinationConfig(t *testing.T) {
	// The containers that run the third-party connector image.
	sourceContainers := map[string]bool{"source": true, "discover": true}
	checked := 0
	for name, pod := range tokenPodVariants() {
		volumes := map[string]v1.Volume{}
		for _, vol := range pod.Spec.Volumes {
			volumes[vol.Name] = vol
		}
		for _, c := range allContainers(pod) {
			if !sourceContainers[c.Name] {
				continue
			}
			checked++
			for _, m := range c.VolumeMounts {
				if m.Name != "shared" && m.Name != "pipes" {
					t.Errorf("%s: source-image container %q mounts %q; it may mount only shared and pipes", name, c.Name, m.Name)
				}
				if volumeHoldsDestinationConfig(volumes[m.Name]) {
					t.Errorf("%s: source-image container %q can read the destination config through %q", name, c.Name, m.Name)
				}
			}
			if _, ok := envValue(c, "DESTINATION_CONFIG_PATH"); ok {
				t.Errorf("%s: source-image container %q is told where the destination config is", name, c.Name)
			}
		}
	}
	if checked == 0 {
		t.Fatal("no source or discover container was checked")
	}
}

func TestReadPodsSnapshotDestinationConfigForTheSidecarOnly(t *testing.T) {
	want := destinationConfigDir + "/" + destinationConfigFile
	for name, pod := range tokenPodVariants() {
		var vol *v1.Volume
		for i := range pod.Spec.Volumes {
			if pod.Spec.Volumes[i].Name == destinationConfigVolumeName {
				vol = &pod.Spec.Volumes[i]
			}
		}
		if !isRead(name) {
			if vol != nil {
				t.Errorf("%s: only read Pods deliver to a destination; this Pod has a %q volume", name, destinationConfigVolumeName)
			}
			continue
		}
		// An emptyDir snapshot, not the Secret: an in-place Secret update during the run must not change the
		// destination of a read that has already started.
		if vol == nil || vol.EmptyDir == nil || vol.Secret != nil {
			t.Fatalf("%s: read Pod needs an emptyDir %q volume, got %+v", name, destinationConfigVolumeName, vol)
		}
		for _, c := range allContainers(pod) {
			var mount *v1.VolumeMount
			for i := range c.VolumeMounts {
				if c.VolumeMounts[i].Name == destinationConfigVolumeName {
					mount = &c.VolumeMounts[i]
				}
			}
			path, hasEnv := envValue(c, "DESTINATION_CONFIG_PATH")
			switch c.Name {
			case "oauth-refresh":
				// Writes the snapshot.
				if mount == nil || mount.ReadOnly || mount.MountPath != destinationConfigDir {
					t.Errorf("%s: oauth-refresh must mount %q writable at %s, got %+v", name, destinationConfigVolumeName, destinationConfigDir, mount)
				}
				if !hasEnv || path != want {
					t.Errorf("%s: oauth-refresh must have DESTINATION_CONFIG_PATH=%s, got %q", name, want, path)
				}
			case "sidecar":
				if mount == nil || !mount.ReadOnly || mount.MountPath != destinationConfigDir {
					t.Errorf("%s: sidecar must mount %q read-only at %s, got %+v", name, destinationConfigVolumeName, destinationConfigDir, mount)
				}
				if !hasEnv || path != want {
					t.Errorf("%s: sidecar must have DESTINATION_CONFIG_PATH=%s, got %q", name, want, path)
				}
			default:
				if mount != nil {
					t.Errorf("%s: container %q mounts the destination config; only oauth-refresh and the sidecar may", name, c.Name)
				}
			}
		}
	}
}

// A check or discover bound to a saved sync (POST /discover?syncId=…) loads the sync, destination included. Only a
// read may carry the destination config into its Pod Secret: oauth-refresh copies whatever the Secret holds, and
// without DESTINATION_CONFIG_PATH it copies into /shared, which the connector mounts.
func TestPodSecretCarriesDestinationConfigOnlyForReads(t *testing.T) {
	runner := &JobRunner{config: reverseTestConfig(), namespace: "default"}
	entry := &SyncEntry{ID: "sync-1", WorkspaceID: "ws-1", Destination: []byte(`{"id":"dst-1","destinationType":"postgres"}`)}
	for _, taskType := range []string{"check", "discover", "read"} {
		secret, err := runner.buildPodSecret("pod-config", PodCtx{TaskType: taskType, SyncID: entry.ID, Entry: entry})
		if err != nil {
			t.Fatalf("%s: buildPodSecret: %v", taskType, err)
		}
		_, has := secret.Data[destinationConfigFile]
		if want := taskType == "read"; has != want {
			t.Errorf("%s: Pod Secret has %s = %t, want %t", taskType, destinationConfigFile, has, want)
		}
	}
}

// oauth-refresh writes the destination snapshot and the sidecar reads it. With a mutable image tag, a node must not
// run a cached old oauth-refresh next to a freshly pulled sidecar, so every container on the sidecar image shares
// one pull policy.
func TestSidecarImageContainersShareOnePullPolicy(t *testing.T) {
	sidecarImage := reverseTestConfig().SidecarImage
	for name, pod := range tokenPodVariants() {
		var policies []string
		for _, c := range allContainers(pod) {
			if c.Image != sidecarImage {
				continue
			}
			policies = append(policies, c.Name+"="+string(c.ImagePullPolicy))
			if c.ImagePullPolicy != sidecarImagePullPolicy {
				t.Errorf("%s: container %q on the sidecar image has pull policy %q, want %q", name, c.Name, c.ImagePullPolicy, sidecarImagePullPolicy)
			}
		}
		if len(policies) < 2 && isRead(name) {
			t.Errorf("%s: expected several sidecar-image containers in a read Pod, got %v", name, policies)
		}
	}
}

// A read Pod from this template must fail before any container runs the connector image if an older sidecar
// image's oauth-refresh wrote the destination config to /shared.
func TestReadPodsGuardAgainstAnOlderOAuthRefresh(t *testing.T) {
	sourceContainers := map[string]bool{"source": true, "discover": true}
	for name, pod := range tokenPodVariants() {
		guard, oauth, firstSource := -1, -1, -1
		for i, c := range allContainers(pod) {
			switch {
			case c.Name == destinationGuardContainerName:
				guard = i
				if len(c.VolumeMounts) != 1 || c.VolumeMounts[0].Name != "shared" || !c.VolumeMounts[0].ReadOnly {
					t.Errorf("%s: %s must mount only shared, read-only, got %+v", name, c.Name, c.VolumeMounts)
				}
				// No other image next to the source's credentials in /shared: the guard runs on the sidecar image.
				if c.Image != reverseTestConfig().SidecarImage {
					t.Errorf("%s: %s runs %q, want the sidecar image", name, c.Name, c.Image)
				}
				if c.TerminationMessagePath != destinationGuardTerminationLog {
					t.Errorf("%s: %s termination message path = %q, want %q", name, c.Name, c.TerminationMessagePath, destinationGuardTerminationLog)
				}
				if !strings.Contains(strings.Join(c.Command, " "), sharedDestinationConfigPath) {
					t.Errorf("%s: %s does not check %s: %v", name, c.Name, sharedDestinationConfigPath, c.Command)
				}
			case c.Name == "oauth-refresh":
				oauth = i
			case sourceContainers[c.Name] && firstSource < 0:
				firstSource = i
			}
		}
		if !isRead(name) {
			if guard >= 0 {
				t.Errorf("%s: only read Pods carry the destination config; this Pod has %s", name, destinationGuardContainerName)
			}
			continue
		}
		if guard < 0 {
			t.Fatalf("%s: read Pod has no %s", name, destinationGuardContainerName)
		}
		if guard < oauth || guard > firstSource {
			t.Errorf("%s: %s at %d must run after oauth-refresh (%d) and before the first connector container (%d)", name, destinationGuardContainerName, guard, oauth, firstSource)
		}
	}
}

// Runs the guard's own shell command against a stand-in for /shared.
func TestDestinationGuardCommand(t *testing.T) {
	var cmd []string
	for _, c := range buildSyncPodTemplate(reverseTestConfig(), PodCtx{TaskType: "read", Inline: &InlinePayload{Package: "test", Version: "latest"}}, "config").Spec.InitContainers {
		if c.Name == destinationGuardContainerName {
			cmd = c.Command
		}
	}
	if len(cmd) != 3 || cmd[0] != "sh" {
		t.Fatalf("unexpected guard command %v", cmd)
	}
	for _, tc := range []struct {
		name     string
		oldWrite bool
		wantFail bool
	}{{"new oauth-refresh, nothing in /shared", false, false}, {"older oauth-refresh wrote /shared", true, true}} {
		dir := t.TempDir()
		if tc.oldWrite {
			if err := os.WriteFile(filepath.Join(dir, destinationConfigFile), []byte(`{}`), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		termLog := filepath.Join(t.TempDir(), "termination-log")
		script := strings.ReplaceAll(strings.ReplaceAll(cmd[2], "/shared/", dir+"/"), destinationGuardTerminationLog, termLog)
		out, err := exec.Command("sh", "-c", script).CombinedOutput()
		if failed := err != nil; failed != tc.wantFail {
			t.Errorf("%s: guard failed = %t, want %t (output %q)", tc.name, failed, tc.wantFail, out)
		}
		msg, _ := os.ReadFile(termLog)
		if !tc.wantFail {
			if len(msg) > 0 {
				t.Errorf("%s: a passing guard must leave no termination message, got %q", tc.name, msg)
			}
			continue
		}
		// The task record keeps the termination message, and the log filter keeps lines containing "error".
		for what, text := range map[string]string{"log": string(out), "termination message": string(msg)} {
			if !strings.HasPrefix(text, "ERROR: ") || !strings.Contains(text, "older than syncctl") {
				t.Errorf("%s: %s must start with ERROR: and say the sidecar image is older than syncctl, got %q", tc.name, what, text)
			}
		}
	}
}
