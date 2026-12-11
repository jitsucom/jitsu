package main

import (
	"bytes"
	"compress/gzip"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jitsucom/bulker/jitsubase/appbase"
	"github.com/stretchr/testify/require"
)

// A request without a Content-Type is read as JSON: Segment's Analytics-CSharp
// uploads gzipped batches to /v1/b with none. A Content-Type that is present is
// checked as before.
func TestBatchHandlerContentType(t *testing.T) {
	data := &StreamsRepositoryData{}
	require.NoError(t, data.Init(strings.NewReader(`[{"stream":{"id":"batch-stream","workspaceId":"ws"}}]`), nil))
	r := &Router{
		Router:     &appbase.Router{Service: appbase.NewServiceBase("test")},
		config:     &Config{},
		repository: securityStreamsRepository{data: data.GetData()},
	}
	engine := gin.New()
	engine.POST("/v1/b", r.BatchHandler)
	for _, tc := range []struct {
		name        string
		contentType []string // values of the Content-Type header; nil sends none
		gzip        bool
		accepted    bool
	}{
		{"absent", nil, false, true},
		{"absent gzip", nil, true, true},
		{"empty", []string{""}, false, true},
		{"json", []string{"application/json"}, false, true},
		{"json with charset", []string{"application/json; charset=utf-8"}, false, true},
		{"text", []string{"text/plain"}, false, true},
		{"text with charset", []string{"text/plain;charset=UTF-8"}, false, true},
		{"form", []string{"application/x-www-form-urlencoded"}, false, false},
		{"parameters only", []string{"; charset=utf-8"}, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := []byte(`{"batch":[]}`)
			if tc.gzip {
				var buf bytes.Buffer
				w := gzip.NewWriter(&buf)
				_, err := w.Write(body)
				require.NoError(t, err)
				require.NoError(t, w.Close())
				body = buf.Bytes()
			}
			req := httptest.NewRequest(http.MethodPost, "/v1/b", bytes.NewReader(body))
			req.SetBasicAuth("batch-stream", "")
			if tc.gzip {
				req.Header.Set("Content-Encoding", "gzip")
			}
			if tc.contentType != nil {
				req.Header["Content-Type"] = tc.contentType
			}
			w := httptest.NewRecorder()
			engine.ServeHTTP(w, req)
			if tc.accepted {
				require.Equal(t, http.StatusOK, w.Code, w.Body.String())
				require.JSONEq(t, `{"ok":true,"receivedEvents":0,"okEvents":0}`, w.Body.String())
			} else {
				require.Equal(t, http.StatusBadRequest, w.Code, w.Body.String())
				require.Contains(t, w.Body.String(), "invalid content type")
			}
		})
	}
}
