package main

import (
	"testing"

	v1 "k8s.io/api/core/v1"
)

// volumeHoldsDestinationConfig reports whether a Pod volume can contain destinationConfig.json: the whole per-Pod
// Secret, or the sidecar's single-key mount of it.
func volumeHoldsDestinationConfig(vol v1.Volume) bool {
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
			for _, e := range c.Env {
				if e.Name == "DESTINATION_CONFIG_PATH" {
					t.Errorf("%s: source-image container %q is told where the destination config is", name, c.Name)
				}
			}
		}
	}
	if checked == 0 {
		t.Fatal("no source or discover container was checked")
	}
}

func TestOnlyTheReadSidecarMountsDestinationConfig(t *testing.T) {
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
		if vol == nil || vol.Secret == nil {
			t.Fatalf("%s: read Pod has no %q Secret volume", name, destinationConfigVolumeName)
		}
		if vol.Secret.SecretName != "config" {
			t.Errorf("%s: %q volume reads Secret %q, want the per-Pod Secret %q", name, destinationConfigVolumeName, vol.Secret.SecretName, "config")
		}
		if len(vol.Secret.Items) != 1 || vol.Secret.Items[0].Key != destinationConfigFile || vol.Secret.Items[0].Path != destinationConfigFile {
			t.Errorf("%s: %q volume must project %s alone, got %+v", name, destinationConfigVolumeName, destinationConfigFile, vol.Secret.Items)
		}
		for _, c := range allContainers(pod) {
			var mount *v1.VolumeMount
			for i := range c.VolumeMounts {
				if c.VolumeMounts[i].Name == destinationConfigVolumeName {
					mount = &c.VolumeMounts[i]
				}
			}
			if c.Name != "sidecar" {
				if mount != nil {
					t.Errorf("%s: container %q mounts the destination config; only the sidecar may", name, c.Name)
				}
				continue
			}
			if mount == nil || !mount.ReadOnly || mount.MountPath != destinationConfigDir {
				t.Errorf("%s: sidecar must mount %q read-only at %s, got %+v", name, destinationConfigVolumeName, destinationConfigDir, mount)
			}
			want := destinationConfigDir + "/" + destinationConfigFile
			found := false
			for _, e := range c.Env {
				if e.Name == "DESTINATION_CONFIG_PATH" {
					found = e.Value == want
				}
			}
			if !found {
				t.Errorf("%s: sidecar must have DESTINATION_CONFIG_PATH=%s", name, want)
			}
		}
	}
}
