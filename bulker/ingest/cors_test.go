package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

// Segment's analytics-next adds X-Retry-Count to the requests it retries. The
// browser sends them only if the preflight allows that header.
func TestCorsAllowsRetryCountHeader(t *testing.T) {
	r := &Router{}
	engine := gin.New()
	engine.Use(r.CorsMiddleware)
	engine.Match([]string{http.MethodOptions, http.MethodPost}, "/v1/b", func(c *gin.Context) { c.Status(http.StatusOK) })
	for _, method := range []string{http.MethodOptions, http.MethodPost} {
		t.Run(method, func(t *testing.T) {
			req := httptest.NewRequest(method, "/v1/b", nil)
			req.Header.Set("Origin", "https://example.org")
			if method == http.MethodOptions {
				req.Header.Set("Access-Control-Request-Method", http.MethodPost)
				req.Header.Set("Access-Control-Request-Headers", "content-type,x-retry-count")
			}
			w := httptest.NewRecorder()
			engine.ServeHTTP(w, req)
			if w.Code != http.StatusOK {
				t.Fatalf("status = %d, want %d", w.Code, http.StatusOK)
			}
			allowed := w.Header().Get("Access-Control-Allow-Headers")
			for _, h := range strings.Split(allowed, ",") {
				if strings.EqualFold(strings.TrimSpace(h), "x-retry-count") {
					return
				}
			}
			t.Errorf("Access-Control-Allow-Headers = %q, want it to include x-retry-count", allowed)
		})
	}
}
