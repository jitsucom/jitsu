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

// parseConnectorReference parses "<package>:<version>" once and returns its canonical form. syncctl gives the Pod
// exactly this reference (connectorImage), so every policy judges the image the runtime pulls: no second parser ever
// reads the original string. Digest references are refused, and the tag must be exactly the version, so a package
// ending in "@sha256" with a hex "version" cannot name one repository to the policies and another to the runtime.
func parseConnectorReference(pkg, ver string) (reference.Named, error) {
	named, err := reference.ParseNormalizedNamed(pkg + ":" + ver)
	if err != nil {
		return nil, fmt.Errorf("image %q is not a valid reference: %v", pkg+":"+ver, err)
	}
	if _, digested := named.(reference.Digested); digested {
		return nil, fmt.Errorf("image %q uses a digest; connectors must be referenced by tag", pkg+":"+ver)
	}
	if tagged, ok := named.(reference.Tagged); !ok || tagged.Tag() != ver {
		return nil, fmt.Errorf("image %q does not end in the version tag %q", pkg+":"+ver, ver)
	}
	canonical, err := canonicalizeNamed(named)
	if err != nil {
		return nil, fmt.Errorf("image %q: %v", pkg+":"+ver, err)
	}
	return canonical, nil
}

// canonicalizeNamed normalises the registry host without moving the boundary between host and repository:
//   - a host containing "." or ":", or "localhost", is lowercased (hostnames are case-insensitive, and it stays a host);
//   - an uppercase single-label host ("AIRBYTE/x") is refused: as written the runtime reads it as a registry, but
//     lowercased it would be a Docker Hub namespace;
//   - Docker Hub's endpoints registry-1.docker.io and index.docker.io become docker.io.
//
// Tag and digest are kept. It is applied to images and to deny-list entries alike.
func canonicalizeNamed(named reference.Named) (reference.Named, error) {
	domain := reference.Domain(named)
	host := strings.ToLower(domain)
	if host != domain && !strings.ContainsAny(host, ".:") && host != "localhost" {
		return nil, fmt.Errorf("registry host %q is ambiguous: refused", domain)
	}
	if host == "registry-1.docker.io" || host == "index.docker.io" {
		host = "docker.io"
	}
	if host == domain {
		return named, nil
	}
	s := host + "/" + reference.Path(named)
	if tagged, ok := named.(reference.Tagged); ok {
		s += ":" + tagged.Tag()
	}
	if digested, ok := named.(reference.Digested); ok {
		s += "@" + digested.Digest().String()
	}
	return reference.ParseNormalizedNamed(s)
}

// connectorImage is the image reference syncctl gives the Pod: the canonical reference in familiar form
// ("airbyte/source-file:0.6.3", "gcr.io/org/repo:1.0") when that short form parses back to the same reference, and
// the fully qualified form otherwise. Shortening drops "docker.io/", so a Docker Hub path whose first component looks
// like a hostname ("docker.io/evil.example/x") would otherwise be read by the runtime as registry "evil.example".
func connectorImage(named reference.Named) string {
	short := reference.FamiliarString(named)
	if again, err := reference.ParseNormalizedNamed(short); err == nil && again.String() == named.String() {
		return short
	}
	return named.String()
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

// imageNameForms lists the spellings an allowlist prefix may use for a canonical repository. A Docker Hub repository
// can be written short ("airbyte/x", "alpine"), with its path ("library/alpine") or with its host ("docker.io/...";
// other Docker Hub hosts are folded into docker.io in the prefixes). Any other registry is matched only by its full
// name: dropping the host there would let "evil.example/airbyte/x" match an allowlist entry "airbyte/".
func imageNameForms(named reference.Named) []string {
	if reference.Domain(named) != "docker.io" {
		return []string{named.Name()}
	}
	path := reference.Path(named)
	forms := []string{reference.FamiliarName(named), path, "docker.io/" + path}
	if forms[0] == forms[1] {
		forms = forms[1:]
	}
	if strings.HasPrefix(path, "library/") {
		// An official image may also be written with its host and short name ("docker.io/alpine").
		forms = append(forms, "docker.io/"+reference.FamiliarName(named))
	}
	return forms
}

// normalizePolicyPrefix brings an allowlist prefix to the canonical spelling: lowercased (registry hosts are
// case-insensitive and repository paths are lowercase by definition), with Docker Hub's other hosts folded into
// docker.io. "GCR.IO/org/" therefore matches gcr.io/org/repo. An entry whose first segment is an uppercase
// single-label host ("BuildRegistry/") is ignored: it named a registry that canonicalizeNamed now refuses, and
// lowercasing it would instead grant the public Docker Hub namespace "buildregistry/". Normalising must never widen
// what an entry allows.
func normalizePolicyPrefix(prefix string) string {
	prefix = strings.TrimSpace(prefix)
	first, _, _ := strings.Cut(prefix, "/")
	if first != strings.ToLower(first) && !strings.ContainsAny(first, ".:") && !strings.EqualFold(first, "localhost") {
		return ""
	}
	prefix = strings.ToLower(prefix)
	for _, host := range []string{"registry-1.docker.io/", "index.docker.io/"} {
		if strings.HasPrefix(prefix, host) {
			return "docker.io/" + strings.TrimPrefix(prefix, host)
		}
	}
	return prefix
}

// connectorPolicyRefusal applies every connector policy to one task or scheduled sync, in order: a valid canonical
// tagged reference, SYNC_ALLOWED_IMAGE_PREFIXES, SYNC_DENIED_IMAGES and, when checkConfig is set, the source
// configuration. It returns the refusal shown to the user ("" when allowed) and a detail for the log.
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

// imageAllowed applies the SYNC_ALLOWED_IMAGE_PREFIXES prefixes, normalised, to every spelling of the canonical
// repository. An empty setting allows any image; a setting with no usable prefix allows none.
func (c *Config) imageAllowed(named reference.Named) bool {
	if strings.TrimSpace(c.SyncAllowedImagePrefixes) == "" {
		return true
	}
	forms := imageNameForms(named)
	for _, prefix := range strings.Split(c.SyncAllowedImagePrefixes, ",") {
		if prefix = normalizePolicyPrefix(prefix); prefix == "" {
			continue
		}
		for _, form := range forms {
			if strings.HasPrefix(form, prefix) {
				return true
			}
		}
	}
	return false
}

// imageDenied reports whether the canonical repository is on SYNC_DENIED_IMAGES. Each entry is parsed and
// canonicalised like an image, so "alpine", "library/alpine", "docker.io/library/alpine" and
// "registry-1.docker.io/library/alpine" all name the same repository (any tag on an entry is ignored). Matching is
// exact: a sibling repository (airbyte/source-file-x) is not denied by an entry for airbyte/source-file; list it
// explicitly. An entry that does not parse is compared, lowercased, to the repository's spellings.
func (c *Config) imageDenied(named reference.Named) bool {
	for _, entry := range strings.Split(c.SyncDeniedImages, ",") {
		entry = strings.ToLower(strings.TrimSpace(entry))
		if entry == "" {
			continue
		}
		if parsed, err := reference.ParseNormalizedNamed(entry); err == nil {
			if canonical, err := canonicalizeNamed(parsed); err == nil && canonical.Name() == named.Name() {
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
	if named, err = canonicalizeNamed(named); err != nil {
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
