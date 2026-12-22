package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"syscall"
)

// The connector can write to /shared and /pipes, and the sidecar runs with credentials the connector must not see
// (its Kubernetes token, the destination config). A file the connector controls could be a symlink to one of them,
// or a FIFO that blocks the reader forever. Every read of such a file goes through openConnectorFile.

type connectorFileKind int

const (
	connectorRegularFile connectorFileKind = iota
	connectorFIFO
)

// openConnectorFile opens path without following a symlink in its last component and returns it only if it is the
// expected kind. A regular file is opened non-blocking, so a FIFO planted in its place cannot hang the caller; a FIFO
// is opened blocking, as a reader waits for its writer. It goes through os.OpenFile, not a raw syscall, so Go
// registers a FIFO with its poller and Close can wake a blocked read at shutdown. The error names the path, never
// the content.
func openConnectorFile(path string, kind connectorFileKind) (*os.File, error) {
	flags := os.O_RDONLY | syscall.O_NOFOLLOW
	if kind == connectorRegularFile {
		flags |= syscall.O_NONBLOCK
	}
	f, err := os.OpenFile(path, flags, 0)
	if err != nil {
		if errors.Is(err, syscall.ELOOP) {
			return nil, fmt.Errorf("refusing %s: it is a symlink", path)
		}
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	switch {
	case kind == connectorRegularFile && !info.Mode().IsRegular():
		_ = f.Close()
		return nil, fmt.Errorf("refusing %s: not a regular file (%s)", path, info.Mode().Type())
	case kind == connectorFIFO && info.Mode()&os.ModeNamedPipe == 0:
		_ = f.Close()
		return nil, fmt.Errorf("refusing %s: not a named pipe (%s)", path, info.Mode().Type())
	}
	return f, nil
}

// readConnectorFile reads a whole regular file the connector could have replaced, with openConnectorFile's checks.
func readConnectorFile(path string) ([]byte, error) {
	f, err := openConnectorFile(path, connectorRegularFile)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(f)
}

// openPipe opens one of the FIFOs pipes-init created, refusing anything the connector put in its place. On refusal it
// reports the path and returns nil; the caller then fails on its first read, as it did when the open failed before.
func (s *AbstractSideCar) openPipe(path string) *os.File {
	f, err := openConnectorFile(path, connectorFIFO)
	if err != nil {
		s.err("cannot open connector pipe: %v", err)
		return nil
	}
	return f
}
