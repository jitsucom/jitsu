package main

import (
	"encoding/json"
	"testing"
)

func TestServiceAccountKeyRejectsOtherCredentialTypes(t *testing.T) {
	for _, raw := range []string{
		"", "not json", `{}`, `{"type":"external_account"}`, `{"type":"impersonated_service_account"}`,
		`{"Type":"service_account"}`, `{"type":"service_account","universe_domain":"example.com"}`,
	} {
		if _, err := serviceAccountKey([]byte(raw)); err == nil {
			t.Errorf("%q was accepted", raw)
		}
	}
}

func TestServiceAccountKeyKeepsOnlyKnownFields(t *testing.T) {
	b, err := serviceAccountKey([]byte(`{"type":"service_account","TYPE":"external_account","client_email":"e",
		"private_key":"k","token_uri":"http://127.0.0.1/","credential_source":{"file":"/etc/hostname"}}`))
	if err != nil {
		t.Fatal(err)
	}
	var key map[string]any
	if err := json.Unmarshal(b, &key); err != nil {
		t.Fatal(err)
	}
	if len(key) != 4 || key["type"] != "service_account" || key["token_uri"] != "https://oauth2.googleapis.com/token" ||
		key["client_email"] != "e" || key["private_key"] != "k" {
		t.Fatalf("unexpected key %v", key)
	}
}
