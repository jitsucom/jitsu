package main

import (
	"encoding/json"
	"strings"
)

// sourceFilePackagePrefix covers airbyte/source-file and its variants. With provider.storage "local" the connector
// reads any path inside the connector container (/proc/self/environ, the mounted ServiceAccount token, ...) and
// returns it through spec/check/discover/read. On 21 Dec 2026 a free-tier account used exactly that. No customer
// source uses "local" (all use HTTPS, SCP or SFTP), so the storage is refused outright.
const sourceFilePackagePrefix = "airbyte/source-file"

const localStorageRefusal = "local file storage is not allowed for this connector"

const deniedImageRefusal = "connector image is blocked"

// sourceImageDenied reports whether pkg is on SYNC_DENIED_IMAGES. Matching is exact after normalisation, so a
// sibling repository (airbyte/source-file-x) is not denied by an entry for airbyte/source-file; list it explicitly.
func (c *Config) sourceImageDenied(pkg string) bool {
	if strings.TrimSpace(c.SyncDeniedImages) == "" {
		return false
	}
	normalized := normalizeImageName(pkg)
	for _, denied := range strings.Split(c.SyncDeniedImages, ",") {
		if denied = normalizeImageName(denied); denied != "" && denied == normalized {
			return true
		}
	}
	return false
}

// normalizeImageName lowercases, trims and drops the default Docker Hub registry host, so "docker.io/airbyte/x" and
// "airbyte/x" name the same image. Docker repository names are lowercase, so case folding loses nothing.
func normalizeImageName(name string) string {
	name = strings.ToLower(strings.TrimSpace(name))
	for _, host := range []string{"index.docker.io/", "docker.io/"} {
		name = strings.TrimPrefix(name, host)
	}
	return name
}

// sourceConfigRefusal returns a non-empty reason when a source's configuration must not be run. It complements
// sourceImageAllowed: the image allowlist cannot tell storage "local" from "HTTPS", since both run the same image.
// An unreadable or absent storage is allowed, so a malformed config fails in the connector as it did before.
func sourceConfigRefusal(pkg string, credentials json.RawMessage) string {
	if !strings.HasPrefix(pkg, sourceFilePackagePrefix) {
		return ""
	}
	storage, ok := sourceFileStorage(credentials)
	if ok && strings.EqualFold(strings.TrimSpace(storage), "local") {
		return localStorageRefusal
	}
	return ""
}

// sourceFileStorage reads credentials.provider.storage. Credentials normally arrive as a JSON object; a JSON string
// holding an object is accepted too, so double-encoded configs are checked rather than skipped.
func sourceFileStorage(credentials json.RawMessage) (string, bool) {
	raw := credentials
	var encoded string
	if json.Unmarshal(raw, &encoded) == nil {
		raw = json.RawMessage(encoded)
	}
	var cfg struct {
		Provider struct {
			Storage *string `json:"storage"`
		} `json:"provider"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil || cfg.Provider.Storage == nil {
		return "", false
	}
	return *cfg.Provider.Storage, true
}

// sourceConfigRefusalForPod applies sourceConfigRefusal to a task. spec carries no source config and is never refused.
func (c *PodCtx) sourceConfigRefusal() string {
	if !c.needsConfigSecret() {
		return ""
	}
	pkg, _, _ := c.PackageRef()
	if c.Entry != nil {
		return sourceConfigRefusal(pkg, c.Entry.Source.Credentials)
	}
	if c.Inline != nil && len(c.Inline.Source) > 0 {
		var wrapper SyncSourceConfig
		if err := json.Unmarshal(c.Inline.Source, &wrapper); err != nil {
			return ""
		}
		return sourceConfigRefusal(pkg, wrapper.Credentials)
	}
	return ""
}
