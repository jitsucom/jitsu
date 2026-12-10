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

// parseSnowflakeDSN builds the connection string exactly as NewSnowflake does and parses it back.
func parseSnowflakeDSN(t *testing.T, config *SnowflakeConfig, key *rsa.PrivateKey) *sf.Config {
	t.Helper()
	dsn, err := sf.DSN(snowflakeDriverConfig(config, key))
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

func TestSnowflakeUnparseableDisableTelemetryIsLeftAlone(t *testing.T) {
	cfg := snowflakeDriverConfig(sfTestConfig("xy12345", map[string]*string{"disableTelemetry": sfStr("maybe")}), nil)
	require.NotNil(t, cfg.Params["disableTelemetry"], "an invalid value must keep failing loudly, as it did on v1")
	_, set := cfg.Params["CLIENT_TELEMETRY_ENABLED"]
	require.False(t, set)
}

// The same SnowflakeConfig is used for every reconnect, so building the driver config must not edit it.
func TestSnowflakeDriverConfigDoesNotChangeTheDestinationSettings(t *testing.T) {
	params := map[string]*string{"region": sfStr("eu-west-1"), "disableTelemetry": sfStr("true"), "role": sfStr("LOADER")}
	config := sfTestConfig("xy12345", params)
	_ = snowflakeDriverConfig(config, nil)
	_ = snowflakeDriverConfig(config, nil)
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
	cfg := snowflakeDriverConfig(config, key)
	require.Equal(t, sf.AuthTypeJwt, cfg.Authenticator)
	require.Equal(t, "", cfg.Password)
	require.Same(t, key, cfg.PrivateKey)
	// and the password method keeps the password
	require.Equal(t, "pw", snowflakeDriverConfig(sfTestConfig("xy12345", nil), nil).Password)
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

// On v1 a region that disagrees with the account's own produced an unusable host name. It is kept as a
// conflict so v2 reports it instead of silently picking one.
func TestSnowflakeRegionQualifiedAccountWithDifferentRegionParameterIsReported(t *testing.T) {
	_, err := sf.DSN(snowflakeDriverConfig(sfTestConfig("xy12345.us-east-1.aws", map[string]*string{"region": sfStr("eu-west-1")}), nil))
	require.Error(t, err)
}

// gosnowflake upper-cases session parameter names while building the login request from a map, so two
// spellings of the same name would make the value that is sent random.
func TestSnowflakeExplicitTelemetryParameterInAnyCaseIsNeverDuplicated(t *testing.T) {
	for _, name := range []string{"client_telemetry_enabled", "Client_Telemetry_Enabled", "CLIENT_TELEMETRY_ENABLED"} {
		cfg := snowflakeDriverConfig(sfTestConfig("xy12345", map[string]*string{"disableTelemetry": sfStr("true"), name: sfStr("true")}), nil)
		var found []string
		for k, v := range cfg.Params {
			if k == "disableTelemetry" || (len(k) == len("CLIENT_TELEMETRY_ENABLED") && strings.EqualFold(k, "CLIENT_TELEMETRY_ENABLED")) {
				found = append(found, k+"="+*v)
			}
		}
		require.Equal(t, []string{name + "=true"}, found, "only the explicit setting may remain")
	}
}
