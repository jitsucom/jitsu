package driver

import (
	"testing"

	"github.com/jitsucom/bulker/jitsubase/utils"
	"github.com/stretchr/testify/require"
)

func TestClearDriverSettingsOfDestinationConfig(t *testing.T) {
	cfg := &RedshiftConfig{}
	require.NoError(t, utils.ParseObject(map[string]any{
		"authenticationMethod": "iam", "serverless": true, "workgroupName": "wg", "database": "db",
		"defaultSchema": "s", "region": "us-east-1", "bucket": "b", "roleARN": "role", "externalID": "ext",
		"params": map[string]any{"roleARN": []string{""}}, "secretsARN": "x", "sharedConfigProfile": "x", "sessionToken": "x",
	}, cfg))
	require.NotEmpty(t, cfg.Params, "the parser fills untagged fields, which is why they are cleared")
	require.NoError(t, cfg.Validate())
	cfg.ClearDriverSettings()
	cfg.Sanitize()

	parsed, err := ParseDSN(cfg.String())
	require.NoError(t, err)
	require.Equal(t, "role", parsed.RoleARN)
	require.Equal(t, "ext", parsed.ExternalID)
	require.Empty(t, parsed.SecretsARN)
	require.Empty(t, parsed.SharedConfigProfile)
	require.Empty(t, parsed.SessionToken)
}

func TestValidateRejectsUnknownAuthenticationMethod(t *testing.T) {
	cfg := &RedshiftConfig{Db: "d", Schema: "s", Region: "r", Bucket: "b", AuthenticationMethod: "other"}
	require.ErrorContains(t, cfg.Validate(), "authenticationMethod")
}

func TestConnectorKeepsTemporaryCredentials(t *testing.T) {
	connector := NewRedshiftConnector(RedshiftConfig{AccessKeyID: "id", SecretAccessKey: "secret", SessionToken: "token"})
	require.Equal(t, "token", connector.(*redshiftDataConnector).cfg.SessionToken)
}
