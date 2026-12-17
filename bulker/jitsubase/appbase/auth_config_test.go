package appbase

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
)

func TestCheckAuthConfig(t *testing.T) {
	for name, tc := range map[string]struct {
		config Config
		ok     bool
	}{
		"no tokens, no opt-out":       {Config{}, false},
		"no tokens, empty strings":    {Config{AuthTokens: "", RawAuthTokens: ""}, false},
		"no tokens, explicit opt-out": {Config{AuthDisabled: true}, true},
		"raw token":                   {Config{RawAuthTokens: "t"}, true},
		"hashed token":                {Config{AuthTokens: "salt.hash"}, true},
		"both":                        {Config{AuthTokens: "salt.hash", RawAuthTokens: "t"}, true},
		"token and opt-out":           {Config{RawAuthTokens: "t", AuthDisabled: true}, true},
		// a list of only separators and blanks holds no token: nothing can authenticate with it
		"raw: only a separator":      {Config{RawAuthTokens: ","}, false},
		"raw: separators and blanks": {Config{RawAuthTokens: " , ,,"}, false},
		"hashed: only a separator":   {Config{AuthTokens: ","}, false},
		"raw: separator and opt-out": {Config{RawAuthTokens: ",", AuthDisabled: true}, true},
		"raw: trailing separator":    {Config{RawAuthTokens: "t,"}, true},
		"raw: leading separator":     {Config{RawAuthTokens: ",t"}, true},
	} {
		t.Run(name, func(t *testing.T) {
			err := checkAuthConfig(tc.config)
			if tc.ok {
				require.NoError(t, err)
			} else {
				require.Error(t, err)
				require.Contains(t, err.Error(), "AUTH_DISABLED")
			}
		})
	}
}

func authStatus(config Config, authorization string) int {
	r := NewRouterBase(config, nil)
	r.Engine().GET("/x", func(c *gin.Context) { c.Status(http.StatusOK) })
	req := httptest.NewRequest(http.MethodGet, "/x", nil)
	if authorization != "" {
		req.Header.Set("Authorization", authorization)
	}
	w := httptest.NewRecorder()
	r.Engine().ServeHTTP(w, req)
	return w.Code
}

func TestAuthDisabledOnlyWithoutTokens(t *testing.T) {
	require.Equal(t, http.StatusOK, authStatus(Config{AuthDisabled: true}, ""), "explicitly disabled: open")
	// the opt-out never weakens configured tokens
	cfg := Config{RawAuthTokens: "secret-token", AuthDisabled: true}
	require.Equal(t, http.StatusUnauthorized, authStatus(cfg, ""))
	require.Equal(t, http.StatusUnauthorized, authStatus(cfg, "Bearer wrong"))
	require.Equal(t, http.StatusOK, authStatus(cfg, "Bearer secret-token"))
}
