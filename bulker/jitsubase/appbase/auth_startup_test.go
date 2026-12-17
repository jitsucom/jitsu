package appbase

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/spf13/viper"
	"github.com/stretchr/testify/require"
)

// JITSU-302, review of 6 Dec 2026. Refusing to start without auth tokens has to happen where the configuration is read, before anything else of the
// service has started: in bulkerapp the Kafka producers and the topic manager were already running when the router was built, so a replica without a
// token joined the consumer groups and left again. And a service whose guarded routes are not its data routes (ingest: only /debug/pprof*) must be able
// to start anyway, with those routes closed, so that one lost secret key does not stop the ingestion of events.

type startupConfig struct {
	Config `mapstructure:",squash"`
}

// a service that keeps starting without a token, with its guarded routes closed (ingest)
type tolerantConfig struct {
	Config `mapstructure:",squash"`
}

func (c *tolerantConfig) CheckAuthConfig() error { return nil }

func initWith(t *testing.T, cfg InstanceConfig, env map[string]string) error {
	t.Helper()
	viper.Reset()
	t.Cleanup(viper.Reset)
	// viper.Reset() clears viper, not the process environment, and the configuration also reads the variables without the prefix: a developer or a CI job that has
	// RAW_AUTH_TOKENS, AUTH_TOKENS or AUTH_DISABLED exported would otherwise change what these tests start from (review of 15 Dec 2026). Every fixture begins
	// with none of them, the prefixed and the unprefixed names alike.
	for _, name := range []string{"AUTH_TOKENS", "RAW_AUTH_TOKENS", "AUTH_DISABLED"} {
		t.Setenv(name, "")
		t.Setenv("AUTHTEST_"+name, "")
	}
	// an instance id from the environment: without one PostInit writes a file under the working directory
	t.Setenv("AUTHTEST_INSTANCE_ID", "authtest-instance")
	for k, v := range env {
		t.Setenv(k, v)
	}
	return InitAppConfig(cfg, &AppSettings{Name: "authtest", ConfigName: "authtest-none", ConfigType: "yaml", EnvPrefix: "AUTHTEST"})
}

func TestInitAppConfigRefusesAServiceWithoutTokens(t *testing.T) {
	err := initWith(t, &startupConfig{}, nil)
	require.Error(t, err, "the configuration of a service without tokens and without AUTH_DISABLED must not initialise")
	require.Contains(t, err.Error(), "AUTH_DISABLED")
}

func TestInitAppConfigAcceptsATokenOrAnExplicitOptOut(t *testing.T) {
	for name, env := range map[string]map[string]string{
		"raw tokens":           {"AUTHTEST_RAW_AUTH_TOKENS": "t"},
		"hashed tokens":        {"AUTHTEST_AUTH_TOKENS": "salt.hash"},
		"opt-out":              {"AUTHTEST_AUTH_DISABLED": "true"},
		"unprefixed token":     {"RAW_AUTH_TOKENS": "t"},
		"unprefixed opt-out":   {"AUTH_DISABLED": "true"},
		"upper case opt-out":   {"AUTHTEST_AUTH_DISABLED": "TRUE"},
		"numeric opt-out":      {"AUTHTEST_AUTH_DISABLED": "1"},
		"token and an opt-out": {"AUTHTEST_RAW_AUTH_TOKENS": "t", "AUTHTEST_AUTH_DISABLED": "true"},
	} {
		t.Run(name, func(t *testing.T) {
			require.NoError(t, initWith(t, &startupConfig{}, env))
		})
	}
}

func TestInitAppConfigRejectsAnOptOutItCannotRead(t *testing.T) {
	// not "true": the service does not start, it does not run open by accident
	for _, v := range []string{"yes", "on", "enabled"} {
		require.Error(t, initWith(t, &startupConfig{}, map[string]string{"AUTHTEST_AUTH_DISABLED": v}), v)
	}
}

func TestAConfigCanOptOutOfTheStartupRefusal(t *testing.T) {
	require.NoError(t, initWith(t, &tolerantConfig{}, nil), "ingest starts without a token: its event routes need none")
}

// Without tokens and without the opt-out the router does not exit and does not open up: the routes that need a token answer 401, the ones that need
// none keep working.
func TestARouterWithoutTokensClosesOnlyTheGuardedRoutes(t *testing.T) {
	r := NewRouterBase(Config{}, []string{"/open"})
	r.Engine().GET("/open", func(c *gin.Context) { c.Status(http.StatusOK) })
	r.Engine().GET("/guarded", func(c *gin.Context) { c.Status(http.StatusOK) })
	status := func(path, authorization string) int {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		if authorization != "" {
			req.Header.Set("Authorization", authorization)
		}
		w := httptest.NewRecorder()
		r.Engine().ServeHTTP(w, req)
		return w.Code
	}
	require.True(t, r.ClosedWithoutTokens())
	require.Equal(t, http.StatusOK, status("/open", ""))
	require.Equal(t, http.StatusUnauthorized, status("/guarded", ""))
	require.Equal(t, http.StatusUnauthorized, status("/guarded", "Bearer anything"), "no token is valid when none is configured")
	require.Equal(t, http.StatusUnauthorized, status("/guarded", "Bearer "), "an empty token is not one either")
}

func TestARouterWithTheOptOutOrTokensIsNotClosed(t *testing.T) {
	require.False(t, NewRouterBase(Config{AuthDisabled: true}, nil).ClosedWithoutTokens())
	require.False(t, NewRouterBase(Config{RawAuthTokens: "t"}, nil).ClosedWithoutTokens())
}

// RAW_AUTH_TOKENS="," is not empty, but it holds no token: the router rejects an empty bearer token, so a service that starts with it has no credential that
// reaches a guarded route, and says nothing about it (review of 7 Dec 2026). The effective list, without empty entries, is what is checked and what the router uses.
func TestADelimiterOnlyTokenListCountsAsNoToken(t *testing.T) {
	for name, env := range map[string]map[string]string{
		"raw":    {"AUTHTEST_RAW_AUTH_TOKENS": ","},
		"hashed": {"AUTHTEST_AUTH_TOKENS": " , "},
	} {
		t.Run(name, func(t *testing.T) {
			require.Error(t, initWith(t, &startupConfig{}, env), "the service must not start with a list that holds no token")
			require.NoError(t, initWith(t, &tolerantConfig{}, env), "ingest starts, and reports it")
		})
	}
}

func TestARouterWithADelimiterOnlyListIsClosedAndSaysSo(t *testing.T) {
	for name, config := range map[string]Config{
		"raw":    {RawAuthTokens: ","},
		"hashed": {AuthTokens: ",,"},
		"blanks": {RawAuthTokens: " , "},
	} {
		t.Run(name, func(t *testing.T) {
			r := NewRouterBase(config, []string{"/open"})
			r.Engine().GET("/open", func(c *gin.Context) { c.Status(http.StatusOK) })
			require.True(t, r.ClosedWithoutTokens(), "no token is configured")
		})
	}
	// a list with a token among the separators works as it did
	r := NewRouterBase(Config{RawAuthTokens: ",secret,"}, nil)
	r.Engine().GET("/guarded", func(c *gin.Context) { c.Status(http.StatusOK) })
	req := httptest.NewRequest(http.MethodGet, "/guarded", nil)
	req.Header.Set("Authorization", "Bearer secret")
	w := httptest.NewRecorder()
	r.Engine().ServeHTTP(w, req)
	require.False(t, r.ClosedWithoutTokens())
	require.Equal(t, http.StatusOK, w.Code)
}
