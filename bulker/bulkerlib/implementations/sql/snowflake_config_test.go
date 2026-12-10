package sql

import (
	"crypto/rand"
	"crypto/rsa"
	"strings"
	"testing"

	sf "github.com/snowflakedb/gosnowflake/v2"
	"github.com/stretchr/testify/require"
)

func sfStr(s string) *string { return &s }

func sfTestConfig(account string, params map[string]*string) *SnowflakeConfig {
	return &SnowflakeConfig{
		Account: account, Username: "u", Password: "pw", Schema: "s", Db: "d", Warehouse: "w",
		Parameters: params,
	}
}

func mustDriverConfig(t *testing.T, config *SnowflakeConfig, key *rsa.PrivateKey) *sf.Config {
	t.Helper()
	cfg, err := snowflakeDriverConfig(config, key)
	require.NoError(t, err)
	return cfg
}

// parseSnowflakeDSN builds the connection string exactly as NewSnowflake does and parses it back.
func parseSnowflakeDSN(t *testing.T, config *SnowflakeConfig, key *rsa.PrivateKey) *sf.Config {
	t.Helper()
	cfg, err := snowflakeDriverConfig(config, key)
	require.NoError(t, err)
	dsn, err := sf.DSN(cfg)
	require.NoError(t, err)
	parsed, err := sf.ParseDSN(dsn)
	require.NoError(t, err, dsn)
	return parsed
}

// JITSU-325: gosnowflake v1 inserted the "region" parameter into the host name. v2 does not, so the
// region has to be moved onto the driver config.
func TestSnowflakeRegionParameterSelectsTheRegionalHost(t *testing.T) {
	params := map[string]*string{"region": sfStr("eu-west-1")}
	parsed := parseSnowflakeDSN(t, sfTestConfig("xy12345", params), nil)
	require.Equal(t, "xy12345.eu-west-1.snowflakecomputing.com", parsed.Host)
	_, stillThere := parsed.Params["region"]
	require.False(t, stillThere, "region must not also be sent as a session parameter")
}

func TestSnowflakeWithoutRegionUsesTheDefaultHost(t *testing.T) {
	parsed := parseSnowflakeDSN(t, sfTestConfig("xy12345", nil), nil)
	require.Equal(t, "xy12345.snowflakecomputing.com", parsed.Host)
	parsed = parseSnowflakeDSN(t, sfTestConfig("myorg-myaccount", map[string]*string{"region": sfStr("  ")}), nil)
	require.Equal(t, "myorg-myaccount.snowflakecomputing.com", parsed.Host, "a blank region is ignored")
}

// The documented way to reach a PrivateLink host is to put the suffix in the account itself.
func TestSnowflakePrivateLinkSuffixInTheAccountWorks(t *testing.T) {
	parsed := parseSnowflakeDSN(t, sfTestConfig("xy12345.eu-central-1.privatelink", nil), nil)
	require.Equal(t, "xy12345.eu-central-1.privatelink.snowflakecomputing.com", parsed.Host)
	parsed = parseSnowflakeDSN(t, sfTestConfig("myorg-myaccount.privatelink", nil), nil)
	require.Equal(t, "myorg-myaccount.privatelink.snowflakecomputing.com", parsed.Host)
}

func TestSnowflakeAccountThatAlreadyHasARegionIsUnchanged(t *testing.T) {
	parsed := parseSnowflakeDSN(t, sfTestConfig("xy12345.us-east-1.aws", nil), nil)
	require.Equal(t, "xy12345.us-east-1.aws.snowflakecomputing.com", parsed.Host)
}

// v1 had a "disableTelemetry" parameter. v2 dropped it; the replacement is the
// CLIENT_TELEMETRY_ENABLED session parameter.
func TestSnowflakeDisableTelemetryBecomesTheSessionParameter(t *testing.T) {
	parsed := parseSnowflakeDSN(t, sfTestConfig("xy12345", map[string]*string{"disableTelemetry": sfStr("true")}), nil)
	require.NotNil(t, parsed.Params["CLIENT_TELEMETRY_ENABLED"])
	require.Equal(t, "false", *parsed.Params["CLIENT_TELEMETRY_ENABLED"])
	_, stillThere := parsed.Params["disableTelemetry"]
	require.False(t, stillThere, "the removed v1 key must not be forwarded to Snowflake")
}

func TestSnowflakeDisableTelemetryFalseChangesNothing(t *testing.T) {
	parsed := parseSnowflakeDSN(t, sfTestConfig("xy12345", map[string]*string{"disableTelemetry": sfStr("false")}), nil)
	_, set := parsed.Params["CLIENT_TELEMETRY_ENABLED"]
	require.False(t, set)
	_, stillThere := parsed.Params["disableTelemetry"]
	require.False(t, stillThere)
}

func TestSnowflakeExplicitTelemetrySessionParameterWins(t *testing.T) {
	params := map[string]*string{"disableTelemetry": sfStr("true"), "CLIENT_TELEMETRY_ENABLED": sfStr("true")}
	parsed := parseSnowflakeDSN(t, sfTestConfig("xy12345", params), nil)
	require.Equal(t, "true", *parsed.Params["CLIENT_TELEMETRY_ENABLED"])
}

func TestSnowflakeUnparseableLegacyParametersFailBeforeLogin(t *testing.T) {
	for _, name := range []string{"disableTelemetry", "insecureMode"} {
		cfg, err := snowflakeDriverConfig(sfTestConfig("xy12345", map[string]*string{name: sfStr("maybe")}), nil)
		require.Error(t, err, name)
		require.Nil(t, cfg)
		require.Contains(t, err.Error(), name)
	}
}

// The same SnowflakeConfig is used for every reconnect, so building the driver config must not edit it.
func TestSnowflakeDriverConfigDoesNotChangeTheDestinationSettings(t *testing.T) {
	params := map[string]*string{"region": sfStr("eu-west-1"), "disableTelemetry": sfStr("true"), "role": sfStr("LOADER")}
	config := sfTestConfig("xy12345", params)
	_ = mustDriverConfig(t, config, nil)
	_ = mustDriverConfig(t, config, nil)
	require.Len(t, config.Parameters, 3)
	require.Equal(t, "eu-west-1", *config.Parameters["region"])
	require.Equal(t, "true", *config.Parameters["disableTelemetry"])
	parsed := parseSnowflakeDSN(t, config, nil)
	require.Equal(t, "xy12345.eu-west-1.snowflakecomputing.com", parsed.Host, "a reconnect must still get the region")
	require.Equal(t, "LOADER", parsed.Role, "other parameters pass through")
}

// v2.3.0 turned OCSP revocation checking off by default; v1 ran it fail-open.
func TestSnowflakeKeepsOCSPFailOpen(t *testing.T) {
	parsed := parseSnowflakeDSN(t, sfTestConfig("xy12345", nil), nil)
	require.Equal(t, sf.OCSPFailOpenTrue, parsed.OCSPFailOpen)
}

func TestSnowflakeKeyPairUsesJWTAndNoPassword(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	config := sfTestConfig("xy12345", nil)
	config.AuthenticationMethod = "key-pair"
	cfg := mustDriverConfig(t, config, key)
	require.Equal(t, sf.AuthTypeJwt, cfg.Authenticator)
	require.Equal(t, "", cfg.Password)
	require.Same(t, key, cfg.PrivateKey)
	// and the password method keeps the password
	require.Equal(t, "pw", mustDriverConfig(t, sfTestConfig("xy12345", nil), nil).Password)
}

// A region-qualified account plus a matching "region" parameter worked on v1. v2's DSN() rejects any
// non-empty Config.Region next to such an account, even a matching one, so the parameter must be dropped.
func TestSnowflakeRegionQualifiedAccountWithMatchingRegionParameterStillWorks(t *testing.T) {
	for _, tc := range []struct{ account, region, host string }{
		{"xy12345.eu-west-1", "eu-west-1", "xy12345.eu-west-1.snowflakecomputing.com"},
		{"xy12345.eu-west-1", " EU-WEST-1 ", "xy12345.eu-west-1.snowflakecomputing.com"},
		{"xy12345.us-east-1.aws", "us-east-1.aws", "xy12345.us-east-1.aws.snowflakecomputing.com"},
	} {
		parsed := parseSnowflakeDSN(t, sfTestConfig(tc.account, map[string]*string{"region": sfStr(tc.region)}), nil)
		require.Equal(t, tc.host, parsed.Host, "account=%q region=%q", tc.account, tc.region)
	}
}

// Known, deliberate difference from v1. v1 appended a region that disagrees with the account's own to the
// host, which is how some destinations added a suffix such as "privatelink" (account xy12345.eu-central-1
// with region "privatelink" gave xy12345.eu-central-1.privatelink.snowflakecomputing.com). That is not
// replicated: no production destination uses the region parameter, and the documented form,
// account=xy12345.eu-central-1.privatelink, works. The conflict is reported by v2 instead of guessed.
func TestSnowflakeRegionQualifiedAccountWithDifferentRegionParameterIsReported(t *testing.T) {
	_, err := sf.DSN(mustDriverConfig(t, sfTestConfig("xy12345.us-east-1.aws", map[string]*string{"region": sfStr("eu-west-1")}), nil))
	require.Error(t, err)
}

// gosnowflake upper-cases session parameter names while building the login request from a map, so two
// spellings of the same name would make the value that is sent random.
func TestSnowflakeExplicitTelemetryParameterInAnyCaseIsNeverDuplicated(t *testing.T) {
	for _, name := range []string{"client_telemetry_enabled", "Client_Telemetry_Enabled", "CLIENT_TELEMETRY_ENABLED"} {
		cfg := mustDriverConfig(t, sfTestConfig("xy12345", map[string]*string{"disableTelemetry": sfStr("true"), name: sfStr("true")}), nil)
		var found []string
		for k, v := range cfg.Params {
			if k == "disableTelemetry" || (len(k) == len("CLIENT_TELEMETRY_ENABLED") && strings.EqualFold(k, "CLIENT_TELEMETRY_ENABLED")) {
				found = append(found, k+"="+*v)
			}
		}
		require.Equal(t, []string{name + "=true"}, found, "only the explicit setting may remain")
	}
}

// v1's insecureMode switched OCSP off. v2 dropped the name, so without a translation it is sent to
// Snowflake as a session parameter and the explicit OCSPFailOpen turns OCSP on, which v2 rejects at
// connect time when CRL checking is enabled as well (the only combination that worked with insecureMode).
func TestSnowflakeInsecureModeTrueSwitchesOCSPOff(t *testing.T) {
	params := map[string]*string{"insecureMode": sfStr("true"), "certRevocationCheckMode": sfStr("enabled")}
	cfg := mustDriverConfig(t, sfTestConfig("xy12345", params), nil)
	require.True(t, cfg.DisableOCSPChecks)
	_, stillThere := cfg.Params["insecureMode"]
	require.False(t, stillThere, "the removed v1 key must not be forwarded to Snowflake")
	parsed := parseSnowflakeDSN(t, sfTestConfig("xy12345", params), nil)
	require.True(t, parsed.DisableOCSPChecks, "and it survives the connection string")
	require.Equal(t, sf.CertRevocationCheckEnabled, parsed.CertRevocationCheckMode, "the CRL setting is untouched")
	_, forwarded := parsed.Params["insecureMode"]
	require.False(t, forwarded)
}

func TestSnowflakeInsecureModeFalseOnlyDropsTheKey(t *testing.T) {
	cfg := mustDriverConfig(t, sfTestConfig("xy12345", map[string]*string{"insecureMode": sfStr("false")}), nil)
	require.False(t, cfg.DisableOCSPChecks)
	require.Equal(t, sf.OCSPFailOpenTrue, cfg.OCSPFailOpen)
	_, stillThere := cfg.Params["insecureMode"]
	require.False(t, stillThere, "a false value was forwarded as a stray session parameter")
}

// With both given, v1's parser logged "disableOCSPChecks takes precedence" (upstream dsn_test.go, v1.19.1),
// so an explicit disableOCSPChecks decides and insecureMode is only dropped. Applying insecureMode on top
// would silently turn OCSP off for a destination that explicitly asked for it to stay on.
func TestSnowflakeExplicitDisableOCSPChecksTakesPrecedenceOverInsecureMode(t *testing.T) {
	for _, tc := range []struct {
		insecure, explicit string
		wantOff            bool
	}{
		{"true", "false", false},
		{"true", "true", true},
		{"false", "true", true},
		{"false", "false", false},
	} {
		params := map[string]*string{"insecureMode": sfStr(tc.insecure), "disableOCSPChecks": sfStr(tc.explicit)}
		cfg := mustDriverConfig(t, sfTestConfig("xy12345", params), nil)
		_, forwarded := cfg.Params["insecureMode"]
		require.False(t, forwarded, "insecureMode must never reach Snowflake as a session parameter")
		parsed := parseSnowflakeDSN(t, sfTestConfig("xy12345", params), nil)
		require.Equal(t, tc.wantOff, parsed.DisableOCSPChecks, "insecureMode=%s disableOCSPChecks=%s", tc.insecure, tc.explicit)
	}
}

func TestSnowflakeExplicitDisableOCSPChecksIsLeftAlone(t *testing.T) {
	parsed := parseSnowflakeDSN(t, sfTestConfig("xy12345", map[string]*string{"disableOCSPChecks": sfStr("true")}), nil)
	require.True(t, parsed.DisableOCSPChecks)
}

// The destination settings are shared by every reconnect, so removing legacy keys must not touch them.
func TestSnowflakeLegacyParametersAreKeptInTheDestinationSettings(t *testing.T) {
	config := sfTestConfig("xy12345", map[string]*string{"insecureMode": sfStr("true"), "disableTelemetry": sfStr("true")})
	_ = mustDriverConfig(t, config, nil)
	_ = mustDriverConfig(t, config, nil)
	require.Len(t, config.Parameters, 2)
	require.True(t, mustDriverConfig(t, config, nil).DisableOCSPChecks, "a reconnect still gets it")
}
