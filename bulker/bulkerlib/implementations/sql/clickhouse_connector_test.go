package sql

import (
	"compress/gzip"
	"compress/zlib"
	"context"
	"database/sql"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/andybalholm/brotli"
	"github.com/stretchr/testify/require"
)

func pingClickHouse(t *testing.T, params map[string]string, handler http.HandlerFunc) error {
	t.Helper()
	server := httptest.NewServer(handler)
	defer server.Close()
	connector, err := newClickHouseConnector(clickhouseDriverConnectionString(&ClickHouseConfig{
		Protocol: ClickHouseProtocolHTTP, Hosts: []string{strings.TrimPrefix(server.URL, "http://")}, Database: "db",
		Parameters: params,
	}))
	require.NoError(t, err)
	db := sql.OpenDB(connector)
	defer db.Close()
	return db.PingContext(context.Background())
}

func TestClickHouseRefusesRedirects(t *testing.T) {
	var reached atomic.Bool
	internal := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		reached.Store(true)
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte("internal-response"))
	}))
	defer internal.Close()
	for _, status := range []int{301, 302, 303, 307, 308} {
		err := pingClickHouse(t, nil, func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, internal.URL, status)
		})
		require.ErrorIs(t, err, errClickHouseRedirect)
	}
	require.False(t, reached.Load())
}

func TestClickHouseLimitsErrorBody(t *testing.T) {
	err := pingClickHouse(t, nil, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte("Code: 60. " + strings.Repeat("x", 3*clickHouseMaxErrorBody)))
	})
	require.ErrorContains(t, err, "Code: 60.")
	require.Less(t, len(err.Error()), clickHouseMaxErrorBody+1000)
}

func TestClickHouseLimitsCompressedErrorBody(t *testing.T) {
	for encoding, newWriter := range map[string]func(io.Writer) io.WriteCloser{
		"gzip":    func(w io.Writer) io.WriteCloser { return gzip.NewWriter(w) },
		"deflate": func(w io.Writer) io.WriteCloser { return zlib.NewWriter(w) },
		"br":      func(w io.Writer) io.WriteCloser { return brotli.NewWriter(w) },
	} {
		err := pingClickHouse(t, map[string]string{"compress": encoding}, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Encoding", encoding)
			w.WriteHeader(http.StatusInternalServerError)
			cw := newWriter(w)
			_, _ = cw.Write([]byte("Code: 60. " + strings.Repeat("x", 3*clickHouseMaxErrorBody)))
			_ = cw.Close()
		})
		require.ErrorContains(t, err, "Code: 60.", encoding)
		require.Less(t, len(err.Error()), clickHouseMaxErrorBody+1000, encoding)
	}
}

func TestClickHouseTransportClosesIdleConnections(t *testing.T) {
	closed := make(chan struct{}, 1)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateClosed {
			closed <- struct{}{}
		}
	}
	server.Start()
	defer server.Close()
	client := http.Client{Transport: clickHouseTransport{next: &http.Transport{}}}
	res, err := client.Get(server.URL)
	require.NoError(t, err)
	_ = res.Body.Close()
	client.CloseIdleConnections()
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("the idle connection stayed open")
	}
}

func TestClickHouseReportsTimeoutWhileReadingAnError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte("Code: 1."))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL, nil)
	require.NoError(t, err)
	_, err = clickHouseTransport{next: &http.Transport{}}.RoundTrip(req)
	require.ErrorIs(t, err, context.DeadlineExceeded)
}
