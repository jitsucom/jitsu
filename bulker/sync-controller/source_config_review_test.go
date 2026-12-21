package main

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/distribution/reference"
	"github.com/jitsucom/bulker/jitsubase/appbase"
	v1 "k8s.io/api/core/v1"
	"k8s.io/client-go/kubernetes/fake"
)

const hex64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// Review P1: policies must judge the repository Kubernetes pulls, not the raw package string.
func TestConnectorRepository(t *testing.T) {
	ok := []struct{ pkg, ver, repo string }{
		{"airbyte/source-file", "0.6.3", "airbyte/source-file"},
		{"docker.io/airbyte/source-file", "latest", "airbyte/source-file"},
		{"index.docker.io/airbyte/source-rss", "1.0", "airbyte/source-rss"},
		{"gcr.io/linear-public-registry/linear-airbyte-source", "latest", "gcr.io/linear-public-registry/linear-airbyte-source"},
	}
	for _, tc := range ok {
		repo, err := connectorRepository(tc.pkg, tc.ver)
		if err != nil || repo != tc.repo {
			t.Errorf("%s:%s: got %q, %v; want %q", tc.pkg, tc.ver, repo, err, tc.repo)
		}
	}
	bad := []struct{ pkg, ver string }{
		{"airbyte/source-declarative-manifest@sha256", hex64}, // digest smuggled through package + version
		{"airbyte/source-file:0.6.3", "x"},                    // tag inside the package
		{"Airbyte/Source-File", "1"},                          // not a valid repository name
		{"airbyte/source-file", ""},                           // no tag
		{"airbyte/source-file", "1 2"},
	}
	for _, tc := range bad {
		if repo, err := connectorRepository(tc.pkg, tc.ver); err == nil {
			t.Errorf("%q:%q accepted as %q", tc.pkg, tc.ver, repo)
		}
	}
}

func TestPolicyClosesReferenceBypasses(t *testing.T) {
	cfg := &Config{SyncAllowedImagePrefixes: "airbyte/,jitsucom/", SyncDeniedImages: testDeniedImages}
	cases := []struct{ pkg, ver, want string }{
		{"airbyte/source-declarative-manifest@sha256", hex64, invalidImageRefusal},
		{"docker.io/airbyte/source-declarative-manifest", "6.0.0", deniedImageRefusal},
		{"airbyte/source-postgres", "3.6.15", ""},
	}
	for _, tc := range cases {
		if got, detail := cfg.connectorPolicyRefusal(tc.pkg, tc.ver, nil, false); got != tc.want {
			t.Errorf("%s:%s: refusal %q (%s), want %q", tc.pkg, tc.ver, got, detail, tc.want)
		}
	}
	// The local-storage check also runs on the parsed repository, so a Docker Hub-qualified name is caught.
	local := json.RawMessage(`{"provider":{"storage":"local"}}`)
	open := &Config{} // no image policies at all
	if got, _ := open.connectorPolicyRefusal("docker.io/airbyte/source-file", "0.6.3", local, true); got != localStorageRefusal {
		t.Errorf("qualified source-file with local storage: refusal %q", got)
	}
	// And CreatePod builds nothing for the digest bypass, for any task type.
	client := fake.NewClientset()
	rc := reverseTestConfig()
	rc.SyncAllowedImagePrefixes, rc.SyncDeniedImages = cfg.SyncAllowedImagePrefixes, cfg.SyncDeniedImages
	runner := &JobRunner{Service: appbase.NewServiceBase("test"), config: rc, namespace: "default", clientset: client, taskStatusCh: make(chan *TaskStatus, 1)}
	for _, task := range []string{"spec", "check", "discover", "read"} {
		st := runner.CreatePod(PodCtx{TaskType: task, Inline: &InlinePayload{Package: "airbyte/source-declarative-manifest@sha256", Version: hex64, Source: json.RawMessage(`{"credentials":{}}`)}})
		if st.Status != StatusCreateFailed || st.Error != invalidImageRefusal {
			t.Fatalf("%s: status %q error %q", task, st.Status, st.Error)
		}
		<-runner.taskStatusCh
	}
	if len(client.Actions()) != 0 {
		t.Fatal("digest bypass created a pod or secret")
	}
}

// Review P1: read provider.storage with the exact keys the Python connector reads.
func TestStorageKeysAreCaseSensitiveLikeTheConnector(t *testing.T) {
	cases := []struct {
		name, credentials string
		refused           bool
	}{
		{"exact local with a case-variant decoy", `{"provider":{"storage":"local","Storage":"HTTPS"}}`, true},
		{"decoy first, exact local last", `{"provider":{"STORAGE":"HTTPS","storage":"local"}}`, true},
		{"exact provider with a case-variant decoy", `{"provider":{"storage":"local"},"Provider":{"storage":"HTTPS"}}`, true},
		{"duplicate exact key: last wins, as in Python", `{"provider":{"storage":"HTTPS","storage":"local"}}`, true},
		{"duplicate exact key ending in HTTPS", `{"provider":{"storage":"local","storage":"HTTPS"}}`, false},
		{"only a case-variant key: the connector has no storage", `{"provider":{"Storage":"local"}}`, false},
		{"storage is not a string", `{"provider":{"storage":1}}`, false},
		{"provider is null", `{"provider":null}`, false},
	}
	for _, tc := range cases {
		got := sourceConfigRefusal("airbyte/source-file", json.RawMessage(tc.credentials))
		if (got != "") != tc.refused {
			t.Errorf("%s: refused=%v, want %v", tc.name, got != "", tc.refused)
		}
	}
}

// Review P2: a policy refusal must not be cached in source_spec.
func TestFailureCacheable(t *testing.T) {
	for refusal := range policyRefusals {
		if failureCacheable(&TaskStatus{Status: StatusCreateFailed, Error: refusal}) {
			t.Errorf("policy refusal %q would be cached", refusal)
		}
	}
	if !failureCacheable(&TaskStatus{Status: StatusFailed, Error: "image pull back-off"}) {
		t.Error("an ordinary spec failure is no longer cached")
	}
	if failureCacheable(&TaskStatus{Status: StatusRunning}) {
		t.Error("a running spec is cached as an error")
	}
}

// Review round 2, P1: policy entries keep working in every valid spelling of a Docker Hub repository.
func TestPolicyMatchesEveryDockerHubSpelling(t *testing.T) {
	allow := []struct {
		prefixes, pkg string
		allowed       bool
	}{
		{"docker.io/airbyte/", "airbyte/source-postgres", true},
		{"docker.io/airbyte/", "docker.io/airbyte/source-postgres", true},
		{"index.docker.io/airbyte/", "airbyte/source-postgres", true},
		{"airbyte/", "docker.io/airbyte/source-postgres", true},
		{"docker.io/", "alpine", true},
		{"library/", "alpine", true},
		{"airbyte/", "evil.example/airbyte/source-github", false}, // another registry never matches by path alone
		{"docker.io/", "gcr.io/org/repo", false},
		{"gcr.io/linear-public-registry/linear-airbyte-source", "gcr.io/linear-public-registry/linear-airbyte-source", true},
		{"linear-public-registry/", "gcr.io/linear-public-registry/linear-airbyte-source", false},
	}
	for _, tc := range allow {
		cfg := &Config{SyncAllowedImagePrefixes: tc.prefixes}
		got, detail := cfg.connectorPolicyRefusal(tc.pkg, "1.0", nil, false)
		if (got == "") != tc.allowed {
			t.Errorf("allowlist %q, image %q: refusal %q (%s), want allowed=%v", tc.prefixes, tc.pkg, got, detail, tc.allowed)
		}
	}
	deny := []struct {
		entry, pkg string
		denied     bool
	}{
		{"docker.io/library/alpine", "alpine", true},
		{"library/alpine", "alpine", true},
		{"alpine", "docker.io/library/alpine", true},
		{"index.docker.io/library/alpine", "alpine", true},
		{"docker.io/airbyte/source-file", "airbyte/source-file", true},
		{"airbyte/source-file:0.6.3", "airbyte/source-file", true}, // a tag on an entry is ignored
		{"airbyte/source-file", "airbyte/source-file-v2", false},
		{"gcr.io/linear-public-registry/linear-airbyte-source", "gcr.io/linear-public-registry/linear-airbyte-source", true},
		{"linear-public-registry/linear-airbyte-source", "gcr.io/linear-public-registry/linear-airbyte-source", false}, // other registry
	}
	for _, tc := range deny {
		cfg := &Config{SyncDeniedImages: tc.entry}
		got, _ := cfg.connectorPolicyRefusal(tc.pkg, "1.0", nil, false)
		if (got == deniedImageRefusal) != tc.denied {
			t.Errorf("deny %q, image %q: refusal %q, want denied=%v", tc.entry, tc.pkg, got, tc.denied)
		}
	}
}

// Review round 3, P1: the inline wrapper's credentials are read with the exact key the sidecar reads.
func TestInlineCredentialsReadLikeTheSidecar(t *testing.T) {
	cfg := &Config{}
	cases := []struct {
		name, wrapper string
		refused       bool
	}{
		{"exact local, decoy Credentials HTTPS", `{"credentials":{"provider":{"storage":"local"}},"Credentials":{"provider":{"storage":"HTTPS"}}}`, true},
		{"decoy first, exact local last", `{"CREDENTIALS":{"provider":{"storage":"HTTPS"}},"credentials":{"provider":{"storage":"local"}}}`, true},
		{"duplicate exact key: last wins, as in the sidecar", `{"credentials":{"provider":{"storage":"HTTPS"}},"credentials":{"provider":{"storage":"local"}}}`, true},
		{"only a case-variant key: the sidecar passes no credentials", `{"Credentials":{"provider":{"storage":"local"}}}`, false},
		{"plain HTTPS", `{"credentials":{"provider":{"storage":"HTTPS"}}}`, false},
	}
	for _, tc := range cases {
		pc := PodCtx{TaskType: "check", Inline: &InlinePayload{Package: "airbyte/source-file", Version: "0.6.3", Source: json.RawMessage(tc.wrapper)}}
		got, _ := cfg.connectorPolicyRefusal("airbyte/source-file", "0.6.3", pc.sourceCredentials(), true)
		if (got == localStorageRefusal) != tc.refused {
			t.Errorf("%s: refusal %q, want refused=%v", tc.name, got, tc.refused)
		}
	}
	client := fake.NewClientset()
	rc := reverseTestConfig()
	runner := &JobRunner{Service: appbase.NewServiceBase("test"), config: rc, namespace: "default", clientset: client, taskStatusCh: make(chan *TaskStatus, 1)}
	st := runner.CreatePod(PodCtx{TaskType: "check", Inline: &InlinePayload{Package: "airbyte/source-file", Version: "0.6.3",
		Source: json.RawMessage(cases[0].wrapper)}})
	<-runner.taskStatusCh
	if st.Error != localStorageRefusal || len(client.Actions()) != 0 {
		t.Fatalf("decoy wrapper: error %q, %d API actions", st.Error, len(client.Actions()))
	}
}

// Review round 3, P1: a registry host in any letter case names the same repository to every policy.
func TestRegistryHostCaseIsNormalized(t *testing.T) {
	for _, tc := range []struct{ pkg, repo string }{
		{"DOCKER.IO/airbyte/source-file", "airbyte/source-file"},
		{"Docker.io/airbyte/source-file", "airbyte/source-file"},
		{"Index.Docker.IO/library/alpine", "alpine"},
		{"GCR.IO/linear-public-registry/linear-airbyte-source", "gcr.io/linear-public-registry/linear-airbyte-source"},
	} {
		if repo, err := connectorRepository(tc.pkg, "1.0"); err != nil || repo != tc.repo {
			t.Errorf("%s: got %q, %v; want %q", tc.pkg, repo, err, tc.repo)
		}
	}
	deny := &Config{SyncDeniedImages: "airbyte/source-file"}
	for _, pkg := range []string{"DOCKER.IO/airbyte/source-file", "Docker.io/airbyte/source-file", "INDEX.DOCKER.IO/airbyte/source-file"} {
		if got, _ := deny.connectorPolicyRefusal(pkg, "0.6.3", nil, false); got != deniedImageRefusal {
			t.Errorf("deny list missed %s: refusal %q", pkg, got)
		}
	}
	allow := &Config{SyncAllowedImagePrefixes: "airbyte/,gcr.io/linear-public-registry/linear-airbyte-source"}
	for _, pkg := range []string{"DOCKER.IO/airbyte/source-postgres", "GCR.IO/linear-public-registry/linear-airbyte-source"} {
		if got, detail := allow.connectorPolicyRefusal(pkg, "1.0", nil, false); got != "" {
			t.Errorf("allowlist refused %s: %s", pkg, detail)
		}
	}
	// A mixed-case host must not turn a digest reference into an accepted one.
	if _, err := parseConnectorReference("DOCKER.IO/airbyte/source-file@sha256", hex64); err == nil {
		t.Error("mixed-case host with a digest was accepted")
	}
}

// Review round 4: one canonical reference for the policies and the Pod.
func TestCanonicalReference(t *testing.T) {
	for _, tc := range []struct{ pkg, image string }{
		{"airbyte/source-file", "airbyte/source-file:1.0"},
		{"DOCKER.IO/airbyte/source-file", "airbyte/source-file:1.0"},
		{"registry-1.docker.io/airbyte/source-file", "airbyte/source-file:1.0"},
		{"Registry-1.Docker.IO/library/alpine", "alpine:1.0"},
		{"GCR.IO/linear-public-registry/linear-airbyte-source", "gcr.io/linear-public-registry/linear-airbyte-source:1.0"},
		{"LOCALHOST:5000/team/conn", "localhost:5000/team/conn:1.0"},
		{"LOCALHOST/team/conn", "localhost/team/conn:1.0"},
	} {
		named, err := parseConnectorReference(tc.pkg, "1.0")
		if err != nil || connectorImage(named) != tc.image {
			t.Errorf("%s: got %v, %v; want %q", tc.pkg, named, err, tc.image)
		}
	}
	// An uppercase single-label host is a registry to the runtime but a Docker Hub namespace once lowercased.
	for _, pkg := range []string{"AIRBYTE/source-postgres", "Airbyte/source-postgres", "REG/team/conn"} {
		if named, err := parseConnectorReference(pkg, "1.0"); err == nil {
			t.Errorf("%s accepted as %v", pkg, named)
		}
	}
	allow := &Config{SyncAllowedImagePrefixes: "airbyte/"}
	if got, _ := allow.connectorPolicyRefusal("AIRBYTE/source-postgres", "1.0", nil, false); got != invalidImageRefusal {
		t.Errorf("ambiguous host: refusal %q", got)
	}
}

func TestPolicyEntriesUseTheCanonicalSpelling(t *testing.T) {
	deny := &Config{SyncDeniedImages: "airbyte/source-file"}
	for _, pkg := range []string{"registry-1.docker.io/airbyte/source-file", "REGISTRY-1.DOCKER.IO/airbyte/source-file"} {
		if got, _ := deny.connectorPolicyRefusal(pkg, "0.6.3", nil, false); got != deniedImageRefusal {
			t.Errorf("deny list missed %s: %q", pkg, got)
		}
	}
	for _, entry := range []string{"registry-1.docker.io/airbyte/source-file", "Index.Docker.IO/airbyte/source-file"} {
		cfg := &Config{SyncDeniedImages: entry}
		if got, _ := cfg.connectorPolicyRefusal("airbyte/source-file", "0.6.3", nil, false); got != deniedImageRefusal {
			t.Errorf("entry %s did not deny airbyte/source-file: %q", entry, got)
		}
	}
	for _, tc := range []struct{ prefix, pkg string }{
		{"GCR.IO/org/", "gcr.io/org/repo"},
		{"GCR.IO/org/", "GCR.IO/org/repo"},
		{"registry-1.docker.io/airbyte/", "airbyte/source-postgres"},
		{"Index.Docker.IO/airbyte/", "airbyte/source-postgres"},
	} {
		cfg := &Config{SyncAllowedImagePrefixes: tc.prefix}
		if got, detail := cfg.connectorPolicyRefusal(tc.pkg, "1.0", nil, false); got != "" {
			t.Errorf("prefix %q refused %s: %s", tc.prefix, tc.pkg, detail)
		}
	}
	if (&Config{SyncAllowedImagePrefixes: " , "}).imageAllowed(mustNamed(t, "airbyte/x")) {
		t.Error("a setting with no usable prefix allowed an image")
	}
}

func mustNamed(t *testing.T, s string) reference.Named {
	t.Helper()
	n, err := reference.ParseNormalizedNamed(s)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func sourceContainerImage(t *testing.T, tpl v1.PodTemplateSpec) string {
	t.Helper()
	for _, c := range tpl.Spec.Containers {
		if c.Name == "source" {
			return c.Image
		}
	}
	t.Fatal("no source container")
	return ""
}

// The Pod pulls the canonical reference, never the caller's spelling.
func TestPodPullsTheCheckedImage(t *testing.T) {
	cfg := reverseTestConfig()
	for _, tc := range []struct{ pkg, want string }{
		{"airbyte/source-postgres", "airbyte/source-postgres:3.6.15"},
		{"docker.io/airbyte/source-postgres", "airbyte/source-postgres:3.6.15"},
		{"REGISTRY-1.DOCKER.IO/airbyte/source-postgres", "airbyte/source-postgres:3.6.15"},
		{"GCR.IO/linear-public-registry/linear-airbyte-source", "gcr.io/linear-public-registry/linear-airbyte-source:3.6.15"},
	} {
		pc := PodCtx{TaskType: "check", Inline: &InlinePayload{Package: tc.pkg, Version: "3.6.15", Source: json.RawMessage(`{"credentials":{}}`)}}
		if got := sourceContainerImage(t, buildSyncPodTemplate(cfg, pc, "secret")); got != tc.want {
			t.Errorf("%s: Pod image %q, want %q", tc.pkg, got, tc.want)
		}
	}
}

// The Pod's config secret carries exactly the credentials the policies checked.
func TestInlineSecretCarriesTheCheckedCredentials(t *testing.T) {
	src := `{"credentials":{"provider":{"storage":"HTTPS"}},"credentials":{"provider":{"storage":"SFTP"}},"Credentials":{"provider":{"storage":"local"}},"package":"airbyte/source-file"}`
	pc := PodCtx{TaskType: "check", Inline: &InlinePayload{Package: "airbyte/source-file", Version: "0.6.3", Source: json.RawMessage(src)}}
	out, err := pc.SourceWrapperJSON()
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(string(out), `"credentials":`); n != 1 {
		t.Fatalf("secret has %d exact credentials keys: %s", n, out)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(out, &m); err != nil {
		t.Fatal(err)
	}
	if string(m["credentials"]) != string(pc.sourceCredentials()) {
		t.Fatalf("secret credentials %s differ from the checked %s", m["credentials"], pc.sourceCredentials())
	}
	if _, err := (&PodCtx{TaskType: "check", Inline: &InlinePayload{Source: json.RawMessage(`["not","an","object"]`)}}).SourceWrapperJSON(); err == nil {
		t.Fatal("a non-object inline config was accepted")
	}
}

// Review round 5, P1: the Pod's image string parses back to the reference the policies approved.
func TestPodImageRoundTrips(t *testing.T) {
	for _, tc := range []struct{ pkg, image string }{
		{"airbyte/source-postgres", "airbyte/source-postgres:1.0"},
		{"docker.io/library/alpine", "alpine:1.0"},
		{"gcr.io/org/repo", "gcr.io/org/repo:1.0"},
		{"docker.io/evil.example/conn", "docker.io/evil.example/conn:1.0"},
		{"docker.io/host:5000/conn", "docker.io/host:5000/conn:1.0"},
	} {
		named, err := parseConnectorReference(tc.pkg, "1.0")
		if err != nil {
			// a path component with ":" is not a valid reference; nothing to give the Pod
			continue
		}
		img := connectorImage(named)
		again, err := reference.ParseNormalizedNamed(img)
		if err != nil || again.String() != named.String() || img != tc.image {
			t.Errorf("%s: Pod image %q re-parses as %v (%v); approved %v; want %q", tc.pkg, img, again, err, named, tc.image)
		}
	}
	cfg := reverseTestConfig()
	pc := PodCtx{TaskType: "check", Inline: &InlinePayload{Package: "docker.io/evil.example/conn", Version: "1.0", Source: json.RawMessage(`{"credentials":{}}`)}}
	img := sourceContainerImage(t, buildSyncPodTemplate(cfg, pc, "secret"))
	if again := mustNamed(t, img); reference.Domain(again) != "docker.io" {
		t.Fatalf("Pod image %q is pulled from registry %q, not docker.io", img, reference.Domain(again))
	}
}

// Review round 5, P2: an ambiguous registry grant is ignored rather than widened into a Docker Hub grant.
func TestAmbiguousRegistryGrantsAreIgnored(t *testing.T) {
	cfg := &Config{SyncAllowedImagePrefixes: "BuildRegistry/"}
	if got, _ := cfg.connectorPolicyRefusal("buildregistry/conn", "1.0", nil, false); got != imageNotAllowedRefusal {
		t.Errorf("BuildRegistry/ granted Docker Hub buildregistry/conn: refusal %q", got)
	}
	for _, tc := range []struct{ prefix, pkg string }{
		{"GCR.IO/org/", "gcr.io/org/repo"},
		{"Localhost:5000/team/", "localhost:5000/team/conn"},
		{"airbyte/,BuildRegistry/", "airbyte/source-postgres"},
	} {
		c := &Config{SyncAllowedImagePrefixes: tc.prefix}
		if got, detail := c.connectorPolicyRefusal(tc.pkg, "1.0", nil, false); got != "" {
			t.Errorf("prefix %q refused %s: %s", tc.prefix, tc.pkg, detail)
		}
	}
}

// Review round 5, P2: a host-qualified short entry for an official image keeps matching.
func TestHostQualifiedOfficialImageEntry(t *testing.T) {
	cfg := &Config{SyncAllowedImagePrefixes: "docker.io/alpine"}
	for _, pkg := range []string{"docker.io/alpine", "alpine", "library/alpine", "docker.io/library/alpine"} {
		if got, detail := cfg.connectorPolicyRefusal(pkg, "3.20", nil, false); got != "" {
			t.Errorf("docker.io/alpine refused %s: %s", pkg, detail)
		}
	}
	if got, _ := cfg.connectorPolicyRefusal("airbyte/source-postgres", "1.0", nil, false); got == "" {
		t.Error("docker.io/alpine allowed an unrelated image")
	}
}

// Review round 6, as a class: every spelling of a registry host is one host to every policy and to the Pod.
func TestEveryRegistryHostSpellingIsOneHost(t *testing.T) {
	deny := &Config{SyncDeniedImages: "airbyte/source-file"}
	prod := &Config{SyncAllowedImagePrefixes: "airbyte/,jitsucom/,gcr.io/linear-public-registry/linear-airbyte-source"}
	for _, host := range []string{"docker.io", "index.docker.io", "registry-1.docker.io"} {
		for _, port := range []string{"", ":443"} {
			for _, h := range []string{host + port, strings.ToUpper(host + port)} {
				named, err := parseConnectorReference(h+"/airbyte/source-file", "0.6.3")
				if err != nil || connectorImage(named) != "airbyte/source-file:0.6.3" {
					t.Errorf("%s: canonical %v (%v), want airbyte/source-file:0.6.3", h, named, err)
					continue
				}
				if got, _ := deny.connectorPolicyRefusal(h+"/airbyte/source-file", "0.6.3", nil, false); got != deniedImageRefusal {
					t.Errorf("%s: deny list missed it (%q)", h, got)
				}
				if got, d := prod.connectorPolicyRefusal(h+"/airbyte/source-postgres", "3.6.15", nil, false); got != "" {
					t.Errorf("%s: prod allowlist refused source-postgres: %s", h, d)
				}
			}
		}
	}
	for _, tc := range []struct{ pkg, image string }{
		{"gcr.io:443/org/repo", "gcr.io:443/org/repo:1.0"}, // other registries keep their port (kubelet pull secrets)
		{"GCR.IO:443/org/repo", "gcr.io:443/org/repo:1.0"},
		{"localhost:443/team/conn", "localhost:443/team/conn:1.0"},
		{"reg:443/team/conn", "reg:443/team/conn:1.0"}, // a single-label host keeps its port: "reg" alone would be Docker Hub
		{"REG:443/team/conn", "reg:443/team/conn:1.0"},
		{"localhost:5000/team/conn", "localhost:5000/team/conn:1.0"},
	} {
		named, err := parseConnectorReference(tc.pkg, "1.0")
		if err != nil || connectorImage(named) != tc.image {
			t.Errorf("%s: got %v (%v), want %q", tc.pkg, named, err, tc.image)
			continue
		}
		if again := mustNamed(t, connectorImage(named)); again.String() != named.String() {
			t.Errorf("%s: Pod image %q re-parses as %v", tc.pkg, connectorImage(named), again)
		}
	}
	allow := []struct {
		prefix, pkg string
		allowed     bool
	}{
		{"registry-1.docker.io", "airbyte/source-postgres", false}, // no "/": one repository, as in the console
		{"registry-1.docker.io/", "airbyte/source-postgres", true},
		{"REGISTRY-1.DOCKER.IO:443/airbyte/", "airbyte/source-postgres", true},
		{"docker.io:443/", "alpine", true},
		{"gcr.io:443/org/", "gcr.io/org/repo", false}, // the port is part of a non-Docker-Hub registry's identity
		{"gcr.io:443/org/", "gcr.io:443/org/repo", true},
		{"gcr.io", "gcr.io/org/repo", false},         // no "/": one repository, as in the console
		{"gcr.io", "gcr.ioevil.com/org/repo", false}, // a bare host grants that registry only
		{"registry-1.docker.io", "gcr.io/org/repo", false},
		{"reg:443/", "reg:443/team/conn", true},
		{"BuildRegistry:443/", "buildregistry/conn", false},
	}
	for _, tc := range allow {
		cfg := &Config{SyncAllowedImagePrefixes: tc.prefix}
		got, detail := cfg.connectorPolicyRefusal(tc.pkg, "1.0", nil, false)
		if (got == "") != tc.allowed {
			t.Errorf("prefix %q, image %q: refusal %q (%s), want allowed=%v", tc.prefix, tc.pkg, got, detail, tc.allowed)
		}
	}
}

// Independent review: syncctl reads SYNC_ALLOWED_IMAGE_PREFIXES and SYNC_DENIED_IMAGES exactly as the console does
// (webapps/console/lib/server/connector-images.ts), so the two gates never disagree on one setting.
func TestPolicyEntriesMatchTheConsole(t *testing.T) {
	linear := "gcr.io/linear-public-registry/linear-airbyte-source"
	allow := []struct {
		entries, pkg string
		allowed      bool
	}{
		{linear, linear, true},
		{linear, linear + "-evil", false},             // an entry without "/" grants exactly one repository
		{linear, linear + "/sub", false},              //
		{"airbyte/", "airbyte/source-postgres", true}, // a trailing "/" grants a namespace
		{"airbyte/source-postgres", "airbyte/source-postgres", true},
		{"airbyte/source-postgres", "airbyte/source-postgres-strict", false},
		{"airbyte/source-postgres:3.6.15", "airbyte/source-postgres", false}, // a tagged entry is not a repository
		{"localhost", "localhost:5000/x", false},
		{"localhost:5000/", "localhost:5000/x", true},
	}
	for _, tc := range allow {
		cfg := &Config{SyncAllowedImagePrefixes: tc.entries}
		if got, detail := cfg.connectorPolicyRefusal(tc.pkg, "1.0", nil, false); (got == "") != tc.allowed {
			t.Errorf("allow %q, image %q: refusal %q (%s), want allowed=%v", tc.entries, tc.pkg, got, detail, tc.allowed)
		}
	}
	for _, entry := range []string{"airbyte/source-file:*", "airbyte/source-file@latest", "airbyte/source-file:0.5.0", "AIRBYTE/SOURCE-FILE", "docker.io/airbyte/source-file@sha256:" + hex64} {
		cfg := &Config{SyncDeniedImages: entry}
		if got, _ := cfg.connectorPolicyRefusal("airbyte/source-file", "0.5.0", nil, false); got != deniedImageRefusal {
			t.Errorf("deny entry %q did not deny airbyte/source-file: %q", entry, got)
		}
	}
	if got, _ := (&Config{SyncDeniedImages: "localhost:5000/x"}).connectorPolicyRefusal("localhost:5000/x", "1", nil, false); got != deniedImageRefusal {
		t.Errorf("a deny entry with a registry port lost its port: %q", got)
	}
}

// Independent review, F1: the local-storage check matches airbyte/source-file on any registry.
func TestLocalStorageRefusedOnMirrors(t *testing.T) {
	local := json.RawMessage(`{"provider":{"storage":"local"},"url":"/proc/self/environ"}`)
	cfg := &Config{}
	for _, pkg := range []string{"mirror.gcr.io/airbyte/source-file", "registry.hub.docker.com/airbyte/source-file", "localhost:5000/airbyte/source-file-secure"} {
		if got, _ := cfg.connectorPolicyRefusal(pkg, "0.5.0", local, true); got != localStorageRefusal {
			t.Errorf("%s with local storage: refusal %q", pkg, got)
		}
	}
	if got, _ := cfg.connectorPolicyRefusal("mirror.gcr.io/other/source-file", "0.5.0", local, true); got != "" {
		t.Errorf("a different namespace was treated as source-file: %q", got)
	}
}

// Independent review, F2 and the deny-only case: configuration that does not do what it appears to is reported.
func TestConnectorPolicyWarnings(t *testing.T) {
	prod := &Config{SyncAllowedImagePrefixes: "airbyte/,jitsucom/,gcr.io/linear-public-registry/linear-airbyte-source",
		SyncDeniedImages: "airbyte/source-declarative-manifest,airbyte/source-file,airbyte/source-file-secure,airbyte/source-rss,airbyte/source-scaffold-source-http,airbyte/source-python-http-tutorial"}
	if w := prod.connectorPolicyWarnings(); len(w) != 0 {
		t.Fatalf("prod configuration produced warnings: %v", w)
	}
	bad := &Config{SyncAllowedImagePrefixes: "BuildRegistry/,airbyte/x:1,airbyte/", SyncDeniedImages: "airbyte/source-file/,Bad Entry"}
	if w := bad.connectorPolicyWarnings(); len(w) != 4 {
		t.Fatalf("want 4 warnings (ambiguous prefix, tagged entry, two unparsable denials), got %d: %v", len(w), w)
	}
	denyOnly := &Config{SyncDeniedImages: "airbyte/source-file"}
	if w := denyOnly.connectorPolicyWarnings(); len(w) != 1 || !strings.Contains(w[0], "not a security boundary") {
		t.Fatalf("deny list without an allowlist: %v", w)
	}
}

// Review round 7: an exact allowlist entry is never widened into a Docker Hub grant, as in the console.
func TestExactAllowEntryNeverWidens(t *testing.T) {
	for _, tc := range []struct {
		entry, pkg string
		allowed    bool
	}{
		{"BuildRegistry/connector", "buildregistry/connector", false},
		{"Alpine", "alpine", false},
		{"GCR.IO/org/repo", "gcr.io/org/repo", true},
		{"Localhost:5000/team/conn", "localhost:5000/team/conn", true},
		{"airbyte/source-postgres", "airbyte/source-postgres", true},
	} {
		cfg := &Config{SyncAllowedImagePrefixes: tc.entry}
		if got, detail := cfg.connectorPolicyRefusal(tc.pkg, "1.0", nil, false); (got == "") != tc.allowed {
			t.Errorf("entry %q, image %q: refusal %q (%s), want allowed=%v", tc.entry, tc.pkg, got, detail, tc.allowed)
		}
	}
	if w := (&Config{SyncAllowedImagePrefixes: "BuildRegistry/connector,airbyte/"}).connectorPolicyWarnings(); len(w) != 1 {
		t.Fatalf("the ignored exact entry is not reported: %v", w)
	}
}

// Review round 7: a private registry's explicit port reaches the Pod unchanged; only Docker Hub drops ":443".
func TestPrivateRegistryPortIsKept(t *testing.T) {
	for _, tc := range []struct{ pkg, image string }{
		{"registry.example:443/team/conn", "registry.example:443/team/conn:1.0"},
		{"registry.example:8443/team/conn", "registry.example:8443/team/conn:1.0"},
		{"registry-1.docker.io:443/airbyte/source-postgres", "airbyte/source-postgres:1.0"},
		{"docker.io:443/library/alpine", "alpine:1.0"},
	} {
		named, err := parseConnectorReference(tc.pkg, "1.0")
		if err != nil || connectorImage(named) != tc.image {
			t.Errorf("%s: Pod image %v (%v), want %q", tc.pkg, named, err, tc.image)
		}
	}
	cfg := reverseTestConfig()
	pc := PodCtx{TaskType: "check", Inline: &InlinePayload{Package: "registry.example:443/team/conn", Version: "1.0", Source: json.RawMessage(`{"credentials":{}}`)}}
	if got := sourceContainerImage(t, buildSyncPodTemplate(cfg, pc, "secret")); got != "registry.example:443/team/conn:1.0" {
		t.Fatalf("Pod image %q lost the registry port", got)
	}
}

// Review round 8: registry-qualified prefixes stay on their registry, and exact entries keep their path case, as in
// the console.
func TestRegistryPrefixesAndExactPathsMatchTheConsole(t *testing.T) {
	for _, tc := range []struct {
		entries, pkg string
		allowed      bool
	}{
		{"localhost/", "docker.io/localhost/connector", false},
		{"localhost/", "localhost/connector", true},
		{"gcr.io/org/", "docker.io/gcr.io/org/x", false},
		{"docker.io/airbyte/", "airbyte/source-postgres", true},
		{"airbyte/", "docker.io/airbyte/source-postgres", true},
		{"airbyte/Source-Postgres", "airbyte/source-postgres", false},
		{"GCR.IO/org/repo", "gcr.io/org/repo", true},
		{"gcr.io/Org/repo", "gcr.io/org/repo", false},
	} {
		cfg := &Config{SyncAllowedImagePrefixes: tc.entries}
		if got, detail := cfg.connectorPolicyRefusal(tc.pkg, "1.0", nil, false); (got == "") != tc.allowed {
			t.Errorf("allow %q, image %q: refusal %q (%s), want allowed=%v", tc.entries, tc.pkg, got, detail, tc.allowed)
		}
	}
	if w := (&Config{SyncAllowedImagePrefixes: "airbyte/Source-Postgres,airbyte/"}).connectorPolicyWarnings(); len(w) != 1 {
		t.Fatalf("an uppercase exact entry is not reported: %v", w)
	}
}
