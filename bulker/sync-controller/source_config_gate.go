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

// parseConnectorReference parses the image reference the Pod will pull (pod_template.go builds it as
// "<package>:<version>"). Every policy is checked against the result, so what is checked is exactly what Kubernetes
// pulls. Digest references are refused: a package ending in "@sha256" with a hex "version" would otherwise name one
// repository to the policies and another to Kubernetes. The tag must be exactly the version.
func parseConnectorReference(pkg, ver string) (reference.Named, error) {
	named, err := reference.ParseNormalizedNamed(pkg + ":" + ver)
	if err != nil {
		return nil, fmt.Errorf("image %q is not a valid reference: %v", pkg+":"+ver, err)
	}
	// Registry hostnames are case-insensitive, so "DOCKER.IO/airbyte/x" pulls the same image as "airbyte/x". Lowercase
	// the host and parse again, which also applies Docker Hub normalisation, before any policy looks at the name.
	if domain := reference.Domain(named); domain != strings.ToLower(domain) {
		suffix := ":" + ver
		if digested, ok := named.(reference.Digested); ok {
			suffix = "@" + digested.Digest().String()
		}
		named, err = reference.ParseNormalizedNamed(strings.ToLower(domain) + "/" + reference.Path(named) + suffix)
		if err != nil {
			return nil, fmt.Errorf("image %q is not a valid reference: %v", pkg+":"+ver, err)
		}
	}
	if _, digested := named.(reference.Digested); digested {
		return nil, fmt.Errorf("image %q uses a digest; connectors must be referenced by tag", pkg+":"+ver)
	}
	if tagged, ok := named.(reference.Tagged); !ok || tagged.Tag() != ver {
		return nil, fmt.Errorf("image %q does not end in the version tag %q", pkg+":"+ver, ver)
	}
	return named, nil
}

// connectorRepository returns the repository of a connector reference in familiar form ("airbyte/source-file",
// "gcr.io/org/repo").
func connectorRepository(pkg, ver string) (string, error) {
	named, err := parseConnectorReference(pkg, ver)
	if err != nil {
		return "", err
	}
	return reference.FamiliarName(named), nil
}

// imageNameForms lists the spellings a policy entry may use for a repository. A Docker Hub repository can be written
// short ("airbyte/x", "alpine"), with its path ("library/alpine") or with the registry host ("docker.io/airbyte/x",
// "index.docker.io/library/alpine"). Any other registry is matched only by its full name: dropping the host there
// would let "evil.example/airbyte/x" match an allowlist entry "airbyte/".
func imageNameForms(named reference.Named) []string {
	if reference.Domain(named) != "docker.io" {
		return []string{named.Name()}
	}
	path := reference.Path(named)
	forms := []string{reference.FamiliarName(named), path, "docker.io/" + path, "index.docker.io/" + path}
	if forms[0] == forms[1] {
		forms = forms[1:]
	}
	return forms
}

// connectorPolicyRefusal applies every connector policy to one task or scheduled sync, in order: a valid tagged
// reference, SYNC_ALLOWED_IMAGE_PREFIXES, SYNC_DENIED_IMAGES and, when checkConfig is set, the source configuration.
// It returns the refusal shown to the user ("" when allowed) and a detail for the log.
func (c *Config) connectorPolicyRefusal(pkg, ver string, credentials json.RawMessage, checkConfig bool) (string, string) {
	named, err := parseConnectorReference(pkg, ver)
	if err != nil {
		return invalidImageRefusal, err.Error()
	}
	repo := reference.FamiliarName(named)
	if !c.imageAllowed(named) {
		return imageNotAllowedRefusal, fmt.Sprintf("image %q is not allowed by SYNC_ALLOWED_IMAGE_PREFIXES", repo)
	}
	if c.imageDenied(named) {
		return deniedImageRefusal, fmt.Sprintf("image %q is denied by SYNC_DENIED_IMAGES", repo)
	}
	if checkConfig {
		if refusal := sourceConfigRefusal(repo, credentials); refusal != "" {
			return refusal, fmt.Sprintf("image %q: %s", repo, refusal)
		}
	}
	return "", ""
}

// imageAllowed applies the SYNC_ALLOWED_IMAGE_PREFIXES prefixes to every spelling of the repository, so an entry
// written "airbyte/" or "docker.io/airbyte/" keeps matching a package written either way.
func (c *Config) imageAllowed(named reference.Named) bool {
	for _, form := range imageNameForms(named) {
		if c.sourceImageAllowed(form) {
			return true
		}
	}
	return false
}

// imageDenied reports whether the repository is on SYNC_DENIED_IMAGES. Each entry is parsed like an image, so
// "alpine", "library/alpine" and "docker.io/library/alpine" all name the same repository, and entries are compared
// by canonical name (any tag on an entry is ignored). Matching is exact: a sibling repository (airbyte/source-file-x)
// is not denied by an entry for airbyte/source-file; list it explicitly. An entry that does not parse is compared
// to the repository's spellings as written.
func (c *Config) imageDenied(named reference.Named) bool {
	for _, entry := range strings.Split(c.SyncDeniedImages, ",") {
		entry = strings.ToLower(strings.TrimSpace(entry))
		if entry == "" {
			continue
		}
		if parsed, err := reference.ParseNormalizedNamed(entry); err == nil {
			if parsed.Name() == named.Name() {
				return true
			}
			continue
		}
		for _, form := range imageNameForms(named) {
			if entry == form {
				return true
			}
		}
	}
	return false
}

// sourceImageDenied reports whether a package name is on SYNC_DENIED_IMAGES, ignoring case and surrounding spaces.
func (c *Config) sourceImageDenied(pkg string) bool {
	named, err := reference.ParseNormalizedNamed(strings.ToLower(strings.TrimSpace(pkg)))
	if err != nil {
		return false
	}
	return c.imageDenied(named)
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
		// The inline wrapper is forwarded to the Pod byte for byte, and the sidecar reads it into a map and takes the
		// exact "credentials" key (sync-sidecar/oauth.go). Read it the same way: a struct decode would fold key case,
		// so {"credentials": <local>, "Credentials": <HTTPS>} would show the policy HTTPS while the connector gets
		// local. With duplicate exact keys the last one wins, in both readers.
		var wrapper map[string]json.RawMessage
		if json.Unmarshal(c.Inline.Source, &wrapper) == nil {
			return wrapper["credentials"]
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
