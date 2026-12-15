package appbase

import (
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/jitsucom/bulker/jitsubase/utils"
)

type CacheTagHeader string

const (
	HTTPTagLastModified CacheTagHeader = "last-modified"
	HTTPTagETag         CacheTagHeader = "etag"
	HTTPTagNone         CacheTagHeader = ""
)

type HTTPRepository[T any] struct {
	*AbstractRepository[T]
	url       string
	token     string
	tagHeader CacheTagHeader
}

func NewHTTPRepository[T any](id, url, token string, tagHeader CacheTagHeader, emptyData RepositoryData[T], attempts int, refreshPeriodSec int, cacheDir string) *HTTPRepository[T] {
	a := NewAbstractRepository[T](id, emptyData, nil, attempts, refreshPeriodSec, cacheDir)
	r := &HTTPRepository[T]{
		AbstractRepository: a,
		url:                url,
		token:              token,
	}
	r.dataSource = r.loadFromHttp
	r.tagHeader = tagHeader
	r.refresh(false)
	r.start()
	return r
}

func (r *HTTPRepository[T]) loadFromHttp(tag any) (reader io.ReadCloser, newTag any, modified bool, err error) {
	// The URL of a configuration source can carry a password (user:password@) and a token in its query, and what this function says goes to the log. It
	// names the place (scheme, host, port, path) and what happened to the request, never the URL as it was configured.
	shownURL := utils.RedactedURL(r.url)
	req, err := http.NewRequest("GET", r.url, nil)
	if err != nil {
		err = r.NewError("Error creating request for loading repository from %s: %v", shownURL, utils.ErrorWithoutURL(err))
		return
	}
	if tag != nil && r.tagHeader != HTTPTagNone {
		switch r.tagHeader {
		case HTTPTagLastModified:
			r.Debugf("Loading repository from %s with If-Modified-Since: %v", shownURL, tag)
			req.Header.Add("If-Modified-Since", (tag.(time.Time)).Format(http.TimeFormat))
		case HTTPTagETag:
			r.Debugf("Loading repository from %s with If-None-Match: %s", shownURL, tag)
			req.Header.Add("If-None-Match", tag.(string))
		}
	} else {
		r.Debugf("Loading repository from %s", shownURL)
	}
	if r.token != "" {
		req.Header.Add("Authorization", fmt.Sprintf("Bearer %s", r.token))
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		err = fmt.Errorf("Error loading repository from %s: %v", shownURL, utils.ErrorWithoutURL(err))
		return
	}
	if resp.StatusCode == http.StatusNotModified {
		_ = resp.Body.Close()
		return nil, tag, false, nil
	} else if resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		// The body of an error answer is neither part of the message nor read. A server's error page can repeat the request (the console's catch-all API
		// route answers a path it does not know with the URL it was asked for, a proxy can echo the Authorization header), and that is what the redaction
		// above removed. Reading it to its declared end would also return the connection to the idle pool, where net/http prints any surplus bytes of a
		// misframed answer with the standard library log, which nothing here can intercept (TestHTTPRepositoryMisframedErrorAnswerDoesNotReachTheStandardLog).
		// Closing it early makes the transport drop the connection instead; the price is a new connection for each retry while the source is failing.
		err = fmt.Errorf("Error loading repository from %s http status: %v", shownURL, resp.StatusCode)
		return
	}
	if r.tagHeader == HTTPTagETag {
		etag := any(resp.Header.Get("etag"))
		if etag != "" {
			newTag = etag
		}
	} else if r.tagHeader == HTTPTagLastModified {
		lastModified := resp.Header.Get("last-modified")
		if lastModified != "" {
			t, err := time.Parse(http.TimeFormat, lastModified)
			if err != nil {
				r.Errorf("Error parsing last-modified header: %v", err)
			} else {
				newTag = t
			}
		}
	}
	return resp.Body, newTag, true, nil
}
