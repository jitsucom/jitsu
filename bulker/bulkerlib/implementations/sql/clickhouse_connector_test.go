package sql

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"context"
	"database/sql"
	"encoding/hex"
	"io"
	"math/rand"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ClickHouse/ch-go/compress"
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

func TestClickHouseLimitsNativelyCompressedErrors(t *testing.T) {
	// text that compresses badly, so that its block is larger than the limit
	noise := make([]byte, 6*clickHouseMaxErrorBody)
	_, err := rand.New(rand.NewSource(1)).Read(noise)
	require.NoError(t, err)
	long := "Code: 60. " + hex.EncodeToString(noise)
	for name, method := range map[string]compress.Method{"lz4": compress.LZ4, "zstd": compress.ZSTD} {
		for _, text := range []string{"Code: 60. short", long, "Code: 60. " + strings.Repeat("x", 100*clickHouseMaxErrorBody)} {
			err := pingClickHouse(t, map[string]string{"compress": name}, func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusInternalServerError)
				writer := compress.NewWriter(compress.LevelZero, method)
				for chunk := range slices.Chunk([]byte(text), 1<<20) {
					_ = writer.Compress(chunk)
					_, _ = w.Write(writer.Data)
				}
			})
			require.ErrorContains(t, err, text[:min(len(text), 1000)], name)
			require.Less(t, len(err.Error()), clickHouseMaxErrorBody+1000, name)
		}
		// a proxy in front of the server answers without blocks
		err := pingClickHouse(t, map[string]string{"compress": name}, func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, "upstream is down", http.StatusBadGateway)
		})
		require.ErrorContains(t, err, "upstream is down", name)
		// not every proxy answers in UTF-8
		err = pingClickHouse(t, map[string]string{"compress": name}, func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, "passerelle indisponible: d\xe9lai", http.StatusBadGateway)
		})
		require.ErrorContains(t, err, "passerelle indisponible: d?lai", name)
		// a damaged block
		err = pingClickHouse(t, map[string]string{"compress": name}, func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write(append(make([]byte, 16), 0x82, 0xff, 0, 0, 0, 1, 0, 0, 0, 7))
		})
		require.ErrorContains(t, err, "can't be decoded", name)
	}
}

func TestUnpackClickHouseBlocksUsesLimitedMemory(t *testing.T) {
	writer := compress.NewWriter(compress.LevelZero, compress.ZSTD)
	require.NoError(t, writer.Compress(make([]byte, 100<<20)))
	large := slices.Clone(writer.Data)
	require.Less(t, len(large), clickHouseMaxErrorRead)
	understated := slices.Clone(large)
	copy(understated[21:], []byte{1, 0, 0, 0})
	// an LZ4 block that claims 128 MB of data
	lz4Block := append(make([]byte, 16), 0x82, 10, 0, 0, 0, 0, 0, 0, 8, 0)

	for name, raw := range map[string][]byte{
		"zstd": large, "zstd with a small declared size": understated, "lz4": lz4Block, "many lz4": bytes.Repeat(lz4Block, 1000),
	} {
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		text := unpackClickHouseBlocks(raw, clickHouseMaxErrorBody)
		runtime.ReadMemStats(&after)
		require.LessOrEqual(t, len(text), clickHouseMaxErrorBody, name)
		require.Less(t, after.TotalAlloc-before.TotalAlloc, uint64(16<<20), name)
	}
}

func TestUnpackClickHouseBlocksHandlesBrokenInput(t *testing.T) {
	writer := compress.NewWriter(compress.LevelZero, compress.LZ4)
	require.NoError(t, writer.Compress([]byte("Code: 60. first")))
	block := slices.Clone(writer.Data)
	for n := range block {
		require.Empty(t, unpackClickHouseBlocks(block[:n], 100), n)
	}
	require.Equal(t, "Code: 60. first", string(unpackClickHouseBlocks(append(slices.Clone(block), block[:20]...), 100)))
	require.Equal(t, "Code", string(unpackClickHouseBlocks(block, 4)))
	require.Empty(t, unpackClickHouseBlocks(append(make([]byte, 17), 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0), 100))
}
