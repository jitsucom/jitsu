package main

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/distribution/reference"
)

// sourceFilePackagePrefix covers airbyte/source-file and its variants. With provider.storage "local" the connector
// reads any path inside the connector container (/proc/self/environ, the mounted ServiceAccount token, ...) and
// returns it through spec/check/discover/read. On 21 Dec 2026 a free-tier account used exactly that. No customer
// source uses "local" (all use HTTPS, SCP or SFTP), so the storage is refused outright.
const sourceFilePackagePrefix = "airbyte/source-file"

// Refusals returned to the caller (and shown in the console). policyRefusals lists them so the task listener can keep
// them out of the spec cache: a policy decision must not outlive the policy that made it.
const (
	invalidImageRefusal    = "connector image reference is invalid"
	imageNotAllowedRefusal = "connector image is not allowed"
	deniedImageRefusal     = "connector image is blocked"
	localStorageRefusal    = "local file storage is not allowed for this connector"
)

var policyRefusals = map[string]bool{
	invalidImageRefusal: true, imageNotAllowedRefusal: true, deniedImageRefusal: true, localStorageRefusal: true,
}

// connectorRepository parses the image reference the Pod will pull (pod_template.go builds it as "<package>:<version>")
// and returns its repository in familiar form ("airbyte/source-file", "gcr.io/org/repo"). Every policy is checked
// against this value, so what is checked is exactly what Kubernetes pulls. Digest references are refused: a package
// ending in "@sha256" with a hex "version" would otherwise name one repository to the policies and another to Kubernetes.
func connectorRepository(pkg, ver string) (string, error) {
	named, err := reference.ParseNormalizedNamed(pkg + ":" + ver)
	if err != nil {
		return "", fmt.Errorf("image %q is not a valid reference: %v", pkg+":"+ver, err)
	}
	if _, digested := named.(reference.Digested); digested {
		return "", fmt.Errorf("image %q uses a digest; connectors must be referenced by tag", pkg+":"+ver)
	}
	if tagged, ok := named.(reference.Tagged); !ok || tagged.Tag() != ver {
		return "", fmt.Errorf("image %q does not end in the version tag %q", pkg+":"+ver, ver)
	}
	return reference.FamiliarName(named), nil
}

// connectorPolicyRefusal applies every connector policy to one task or scheduled sync, in order: a valid tagged
// reference, SYNC_ALLOWED_IMAGE_PREFIXES, SYNC_DENIED_IMAGES and, when checkConfig is set, the source configuration.
// It returns the refusal shown to the user ("" when allowed) and a detail for the log.
func (c *Config) connectorPolicyRefusal(pkg, ver string, credentials json.RawMessage, checkConfig bool) (string, string) {
	repo, err := connectorRepository(pkg, ver)
	if err != nil {
		return invalidImageRefusal, err.Error()
	}
	if !c.sourceImageAllowed(repo) {
		return imageNotAllowedRefusal, fmt.Sprintf("image %q is not allowed by SYNC_ALLOWED_IMAGE_PREFIXES", repo)
	}
	if c.sourceImageDenied(repo) {
		return deniedImageRefusal, fmt.Sprintf("image %q is denied by SYNC_DENIED_IMAGES", repo)
	}
	if checkConfig {
		if refusal := sourceConfigRefusal(repo, credentials); refusal != "" {
			return refusal, fmt.Sprintf("image %q: %s", repo, refusal)
		}
	}
	return "", ""
}

// sourceImageDenied reports whether a repository is on SYNC_DENIED_IMAGES. Matching is exact after normalisation, so a
// sibling repository (airbyte/source-file-x) is not denied by an entry for airbyte/source-file; list it explicitly.
func (c *Config) sourceImageDenied(repo string) bool {
	if strings.TrimSpace(c.SyncDeniedImages) == "" {
		return false
	}
	normalized := normalizeImageName(repo)
	for _, denied := range strings.Split(c.SyncDeniedImages, ",") {
		if denied = normalizeImageName(denied); denied != "" && denied == normalized {
			return true
		}
	}
	return false
}

// normalizeImageName lowercases, trims and drops the default Docker Hub registry host, so "docker.io/airbyte/x" and
// "airbyte/x" name the same image. It is applied to deny-list entries; repositories already come from
// connectorRepository in familiar form.
func normalizeImageName(name string) string {
	name = strings.ToLower(strings.TrimSpace(name))
	for _, host := range []string{"index.docker.io/", "docker.io/"} {
		name = strings.TrimPrefix(name, host)
	}
	return name
}

// sourceConfigRefusal returns a non-empty reason when a source's configuration must not be run. It complements the
// image policies: they cannot tell storage "local" from "HTTPS", since both run the same image. An unreadable or
// absent storage is allowed, so a malformed config fails in the connector as it did before.
func sourceConfigRefusal(repo string, credentials json.RawMessage) string {
	if !strings.HasPrefix(repo, sourceFilePackagePrefix) {
		return ""
	}
	storage, ok := sourceFileStorage(credentials)
	if ok && strings.EqualFold(strings.TrimSpace(storage), "local") {
		return localStorageRefusal
	}
	return ""
}

// sourceFileStorage reads credentials["provider"]["storage"] with exact, case-sensitive keys, as the Python connector
// does (config["provider"]["storage"]). Decoding into a Go struct would fold key case, so {"storage":"local",
// "Storage":"HTTPS"} would read "HTTPS" here while the connector runs "local". With duplicate exact keys the last one
// wins, in Go maps and in Python dicts alike. Credentials normally arrive as a JSON object; a JSON string holding an
// object is accepted too, so double-encoded configs are checked rather than skipped.
func sourceFileStorage(credentials json.RawMessage) (string, bool) {
	raw := credentials
	var encoded string
	if json.Unmarshal(raw, &encoded) == nil {
		raw = json.RawMessage(encoded)
	}
	var top map[string]json.RawMessage
	if json.Unmarshal(raw, &top) != nil {
		return "", false
	}
	var provider map[string]json.RawMessage
	if json.Unmarshal(top["provider"], &provider) != nil {
		return "", false
	}
	var storage string
	if json.Unmarshal(provider["storage"], &storage) != nil {
		return "", false
	}
	return storage, true
}

// sourceCredentials returns the source credentials a task carries: the stored sync's for a scheduled or manual read,
// the inline wrapper's for check/discover. spec carries none.
func (c *PodCtx) sourceCredentials() json.RawMessage {
	if c.Entry != nil {
		return c.Entry.Source.Credentials
	}
	if c.Inline != nil && len(c.Inline.Source) > 0 {
		var wrapper SyncSourceConfig
		if json.Unmarshal(c.Inline.Source, &wrapper) == nil {
			return wrapper.Credentials
		}
	}
	return nil
}

// specErrorCacheable reports whether a finished spec task's error belongs in the source_spec cache. Policy refusals
// do not: the console serves cached spec errors without asking syncctl, so a stored refusal would outlive a rollback
// of the policy. The console shows the refusal from the synchronous /spec response and writes no pending row for it.
func specErrorCacheable(st *TaskStatus) bool {
	failed := st.Status == StatusCreateFailed || st.Status == StatusFailed || st.Status == StatusInitTimeout
	return failed && !policyRefusals[st.Error]
}
