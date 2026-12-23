package sql

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"context"
	"database/sql/driver"
	"errors"
	"io"
	"net/http"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/andybalholm/brotli"
)

// clickHouseMaxErrorBody limits the size of a failed response. The driver reads it whole and
// puts it in the error message. LZ4 and ZSTD blocks are unpacked later, by the driver, so the
// limit is low enough to keep an unpacked LZ4 body small too.
const clickHouseMaxErrorBody = 64 << 10

var errClickHouseRedirect = errors.New("ClickHouse server answered with a redirect")

// clickHouseConnector does what sql.Open("clickhouse", dsn) does, with a restricted HTTP transport.
type clickHouseConnector struct {
	options clickhouse.Options
}

func newClickHouseConnector(dsn string) (driver.Connector, error) {
	options, err := clickhouse.ParseDSN(dsn)
	if err != nil {
		return nil, err
	}
	options.ClientInfo.Comment = []string{"database/sql"}
	options.TransportFunc = func(transport *http.Transport) (http.RoundTripper, error) {
		return clickHouseTransport{next: transport}, nil
	}
	return &clickHouseConnector{options: *options}, nil
}

// Connect uses a new driver connector each time, as sql.Open does: a shared one would start
// spreading connections over the hosts of a multi-host destination.
func (c *clickHouseConnector) Connect(ctx context.Context) (driver.Conn, error) {
	options := c.options
	return clickhouse.Connector(&options).Connect(ctx)
}

func (c *clickHouseConnector) Driver() driver.Driver {
	return clickhouse.Connector(&clickhouse.Options{}).Driver()
}

// clickHouseTransport refuses redirects: the server could otherwise point this host at any
// internal address and get the response back in the error message.
type clickHouseTransport struct {
	next *http.Transport
}

func (t clickHouseTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	res, err := t.next.RoundTrip(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode >= 300 && res.StatusCode < 400 {
		_ = res.Body.Close()
		return nil, errClickHouseRedirect
	}
	if res.StatusCode != http.StatusOK {
		limitClickHouseErrorBody(res)
		if err := req.Context().Err(); err != nil {
			return nil, err
		}
	}
	return res, nil
}

// CloseIdleConnections is called by http.Client when the driver closes a connection.
func (t clickHouseTransport) CloseIdleConnections() {
	t.next.CloseIdleConnections()
}

// limitClickHouseErrorBody replaces the body with at most clickHouseMaxErrorBody decoded bytes.
// HTTP compression is undone here, because the driver would unpack it without a limit.
func limitClickHouseErrorBody(res *http.Response) {
	defer res.Body.Close()
	var reader io.Reader = res.Body
	var err error
	if !res.Uncompressed {
		switch res.Header.Get("Content-Encoding") {
		case "gzip":
			reader, err = gzip.NewReader(res.Body)
		case "deflate":
			reader, err = zlib.NewReader(res.Body)
		case "br":
			reader = brotli.NewReader(res.Body)
		}
	}
	var body []byte
	if err == nil {
		// keep what was read before an error: a partial message is better than none
		body, _ = io.ReadAll(io.LimitReader(reader, clickHouseMaxErrorBody))
	}
	res.Header.Del("Content-Encoding")
	res.Body = io.NopCloser(bytes.NewReader(body))
}
