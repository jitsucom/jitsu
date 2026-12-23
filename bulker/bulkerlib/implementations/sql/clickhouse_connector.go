package sql

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"context"
	"database/sql/driver"
	"encoding/binary"
	"errors"
	"io"
	"net/http"

	"github.com/ClickHouse/ch-go/compress"
	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/andybalholm/brotli"
	"github.com/klauspost/compress/zstd"
	"github.com/pierrec/lz4/v4"
)

const (
	// clickHouseMaxErrorBody limits the text of a failed response. The driver reads it whole and
	// puts it in the error message.
	clickHouseMaxErrorBody = 64 << 10
	// clickHouseMaxErrorRead limits what is read to get that text. It has to fit a whole
	// compressed block (up to 1 MB in ClickHouse): a cut one can't be unpacked.
	clickHouseMaxErrorRead = 2 << 20
	// clickHouseMaxErrorBlock limits the memory used to unpack one block
	clickHouseMaxErrorBlock = 4 << 20
)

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
	native := options.Compression != nil &&
		(options.Compression.Method == clickhouse.CompressionLZ4 || options.Compression.Method == clickhouse.CompressionZSTD)
	options.TransportFunc = func(transport *http.Transport) (http.RoundTripper, error) {
		return clickHouseTransport{next: transport, nativeBlocks: native}, nil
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
	// nativeBlocks is set when the driver expects responses in ClickHouse's compressed blocks
	nativeBlocks bool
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
		limitClickHouseErrorBody(res, t.nativeBlocks)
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

// limitClickHouseErrorBody replaces the body with at most clickHouseMaxErrorBody bytes of decoded
// text. All compression is undone here, because the driver would unpack it without a limit.
func limitClickHouseErrorBody(res *http.Response, nativeBlocks bool) {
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
	// read errors are ignored: a partial message is better than none
	if err == nil && nativeBlocks {
		raw, _ := io.ReadAll(io.LimitReader(reader, clickHouseMaxErrorRead))
		body = unpackClickHouseBlocks(raw, clickHouseMaxErrorBody)
		if len(body) == 0 {
			// not in blocks, for example an error of a proxy
			body = raw[:min(len(raw), clickHouseMaxErrorBody)]
			if bytes.IndexByte(body, 0) >= 0 {
				// not text: a block that can't be unpacked has zeros in its header
				body = []byte("the response can't be decoded")
			}
			body = bytes.ToValidUTF8(body, []byte("?"))
		}
		// the driver unpacks the body again, so wrap it in a block without compression
		writer := compress.NewWriter(compress.LevelZero, compress.None)
		if err := writer.Compress(body); err == nil {
			body = writer.Data
		}
	} else if err == nil {
		body, _ = io.ReadAll(io.LimitReader(reader, clickHouseMaxErrorBody))
	}
	res.Header.Del("Content-Encoding")
	res.Body = io.NopCloser(bytes.NewReader(body))
}

// unpackClickHouseBlocks returns up to limit bytes of text from compressed blocks and stops at the
// first block it can't unpack. The reader of ch-go is not used because it unpacks a block whole:
// a small one can take gigabytes of memory. Each block is: checksum (16 bytes), method (1),
// size of the block without the checksum (4), size of the unpacked data (4), data.
func unpackClickHouseBlocks(raw []byte, limit int) []byte {
	const checksumSize, headerSize = 16, 9
	decoder, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1), zstd.WithDecoderLowmem(true),
		zstd.WithDecoderMaxMemory(clickHouseMaxErrorBlock))
	if err != nil {
		return nil
	}
	defer decoder.Close()
	var text, buffer []byte
	for len(text) < limit && len(raw) > checksumSize+headerSize {
		header := raw[checksumSize:]
		size := int64(binary.LittleEndian.Uint32(header[1:]))
		unpackedSize := int64(binary.LittleEndian.Uint32(header[5:]))
		if size < headerSize || size > int64(len(header)) {
			break
		}
		data := header[headerSize:size]
		switch header[0] {
		case 0x02: // not compressed
		case 0x82: // LZ4
			if unpackedSize > clickHouseMaxErrorBlock {
				return text
			}
			if int64(len(buffer)) < unpackedSize {
				buffer = make([]byte, unpackedSize)
			}
			n, err := lz4.UncompressBlock(data, buffer[:unpackedSize])
			if err != nil {
				return text
			}
			data = buffer[:n]
		case 0x90: // ZSTD
			if err := decoder.Reset(bytes.NewReader(data)); err != nil {
				return text
			}
			data, _ = io.ReadAll(io.LimitReader(decoder, int64(limit-len(text))))
			if len(data) == 0 {
				return text
			}
		default:
			return text
		}
		text = append(text, data[:min(len(data), limit-len(text))]...)
		raw = header[size:]
	}
	return text
}
