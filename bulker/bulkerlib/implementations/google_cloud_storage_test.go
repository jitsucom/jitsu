package implementations

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"
)

// TestGoogleConfigValidateForbidsAmbient locks in that Validate() requires an
// explicit credential and never accepts ambient / Application Default
// Credentials — the single chokepoint every gcs/bigquery construction path
// flows through. See the confused-deputy note on Validate().
func TestGoogleConfigValidateForbidsAmbient(t *testing.T) {
	cases := []struct {
		name    string
		keyFile any
		wantErr bool
	}{
		{"workload_identity sentinel", "workload_identity", true},
		{"empty string", "", true},
		{"absent keyFile (nil)", nil, true},
		{"empty map", map[string]any{}, true},
		{"wrong type", 42, true},
		{"json key string", `{"type":"service_account"}`, false},
		{"json key object", map[string]any{"type": "service_account"}, false},
		{"file path", "/etc/gcp/key.json", true},
		{"external account string", `{"type":"external_account","token_url":"https://example.com"}`, true},
		{"external account object", map[string]any{"type": "external_account"}, true},
		{"impersonated account", `{"type":"impersonated_service_account"}`, true},
		{"no type", `{"client_email":"a"}`, true},
		{"differently cased type", `{"Type":"service_account"}`, true},
		{"not an object", `["{"]`, true},
		{"other universe", `{"type":"service_account","universe_domain":"example.com"}`, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			gc := &GoogleConfig{KeyFile: c.keyFile}
			err := gc.Validate()
			if (err != nil) != c.wantErr {
				t.Fatalf("Validate() err=%v, wantErr=%v", err, c.wantErr)
			}
			if err == nil && gc.Credentials == nil {
				t.Fatalf("Validate() succeeded but left Credentials nil — an ADC path")
			}
		})
	}
}

func TestServiceAccountKeyKeepsOnlyKnownFields(t *testing.T) {
	b, err := serviceAccountKey([]byte(`{"type":"service_account","TYPE":"external_account","project_id":"p",
		"private_key":"k","client_email":"e","token_uri":"http://127.0.0.1/","Token_Uri":"http://127.0.0.1/",
		"credential_source":{"file":"/etc/hostname"},"universe_domain":"googleapis.com"}`))
	require.NoError(t, err)
	var key map[string]any
	require.NoError(t, json.Unmarshal(b, &key))
	require.Equal(t, map[string]any{
		"type": "service_account", "project_id": "p", "private_key": "k", "client_email": "e", "token_uri": googleTokenURL,
	}, key)
}
