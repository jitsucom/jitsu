package implementations

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestS3SanitizeDropsCustomEndpointForIAM(t *testing.T) {
	iam := &S3Config{AuthenticationMethod: "iam", RoleARN: "r", ExternalID: "e", Endpoint: "https://example.com"}
	iam.Sanitize()
	require.Empty(t, iam.Endpoint)
	keys := &S3Config{AccessKeyID: "a", SecretAccessKey: "s", Endpoint: "https://example.com"}
	keys.Sanitize()
	require.Equal(t, "https://example.com", keys.Endpoint)
}
