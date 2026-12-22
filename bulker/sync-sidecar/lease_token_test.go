package main

import (
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

// writeSAFile replaces a file the way kubelet updates a projected volume: write a new file, then rename it over the
// old one, so a reader never sees a partial token.
func writeSAFile(t *testing.T, dir, name, content string) {
	t.Helper()
	tmp := filepath.Join(dir, "."+name+".tmp")
	if err := os.WriteFile(tmp, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, filepath.Join(dir, name)); err != nil {
		t.Fatal(err)
	}
}

// A sync can run longer than its projected token. Every Lease request must carry the token now in the file, not the
// one read when the client was created.
func TestLeaseClientSendsTheCurrentProjectedToken(t *testing.T) {
	var mu sync.Mutex
	var seen []string
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seen = append(seen, r.Header.Get("Authorization"))
		mu.Unlock()
		w.WriteHeader(http.StatusNotFound)
	}))
	defer server.Close()

	dir := t.TempDir()
	writeSAFile(t, dir, "ca.crt", string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})))
	writeSAFile(t, dir, "token", "token-1\n")
	c, err := newLeaseClientFrom(dir, "default")
	if err != nil {
		t.Fatal(err)
	}
	c.apiServer = server.URL

	get := func() {
		t.Helper()
		if _, _, err := c.do(http.MethodGet, "sync-lease", nil); err != nil {
			t.Fatal(err)
		}
	}
	get()
	writeSAFile(t, dir, "token", "token-2\n") // kubelet rotated the token
	get()
	// A failed read (the file briefly missing) keeps the last token rather than sending none.
	if err := os.Remove(filepath.Join(dir, "token")); err != nil {
		t.Fatal(err)
	}
	get()
	writeSAFile(t, dir, "token", "token-3")
	get()

	want := []string{"Bearer token-1", "Bearer token-2", "Bearer token-2", "Bearer token-3"}
	mu.Lock()
	defer mu.Unlock()
	if len(seen) != len(want) {
		t.Fatalf("requests = %v, want %v", seen, want)
	}
	for i := range want {
		if seen[i] != want[i] {
			t.Errorf("request %d sent %q, want %q (all: %v)", i+1, seen[i], want[i], seen)
		}
	}
}

// The renewer goroutine and the release on SIGTERM can send requests at the same time. Every one must succeed and
// carry one of the two tokens the file held: never an empty "Bearer" or a torn read.
func TestLeaseClientTokenReadsAreSafeConcurrently(t *testing.T) {
	var mu sync.Mutex
	headers := map[string]int{}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		headers[r.Header.Get("Authorization")]++
		mu.Unlock()
		w.WriteHeader(http.StatusNotFound)
	}))
	defer server.Close()
	dir := t.TempDir()
	writeSAFile(t, dir, "ca.crt", string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})))
	writeSAFile(t, dir, "token", "token-a")
	c, err := newLeaseClientFrom(dir, "default")
	if err != nil {
		t.Fatal(err)
	}
	c.apiServer = server.URL
	const requests = 20
	errs := make(chan error, requests)
	var wg sync.WaitGroup
	for i := 0; i < requests; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _, err := c.do(http.MethodGet, "sync-lease", nil)
			errs <- err
		}()
		if i%5 == 0 {
			writeSAFile(t, dir, "token", "token-b")
		}
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Errorf("a concurrent Lease request failed: %v", err)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	total := 0
	for header, n := range headers {
		if header != "Bearer token-a" && header != "Bearer token-b" {
			t.Errorf("%d request(s) sent Authorization %q, want one of the two tokens", n, header)
		}
		total += n
	}
	if total != requests {
		t.Errorf("server saw %d requests, want %d", total, requests)
	}
}
