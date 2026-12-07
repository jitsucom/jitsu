package main

import (
	"testing"

	"github.com/jitsucom/bulker/jitsubase/appbase"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/stretchr/testify/require"
)

// JITSU-302, review of 6 Dec 2026. The only routes of ingest that need the auth token are /debug/pprof*; every event route is in the no-auth list. Refusing
// to start without a token would let one lost secret key stop the ingestion of events (pods recycle, scale up, and do not come back) to protect pprof. So
// ingest starts, keeps the routes that need the token closed (the router answers 401), says so in an error log and raises a metric.

func TestIngestStartsWithoutAnAuthToken(t *testing.T) {
	require.NoError(t, (&Config{}).CheckAuthConfig(), "ingest must start without a token")
	// what the other services do, so the override is what makes the difference
	require.Error(t, appbase.Config{}.CheckAuthConfig())
}

func TestAMissingTokenIsReportedByAMetric(t *testing.T) {
	recordAuthState(appbase.NewRouterBase(appbase.Config{}, []string{"/health"}))
	require.Equal(t, 1.0, testutil.ToFloat64(ingestAuthMisconfigured))

	recordAuthState(appbase.NewRouterBase(appbase.Config{RawAuthTokens: "t"}, []string{"/health"}))
	require.Equal(t, 0.0, testutil.ToFloat64(ingestAuthMisconfigured))

	recordAuthState(appbase.NewRouterBase(appbase.Config{AuthDisabled: true}, []string{"/health"}))
	require.Equal(t, 0.0, testutil.ToFloat64(ingestAuthMisconfigured), "an explicit opt-out is not a misconfiguration")
}

func TestADelimiterOnlyTokenListIsReportedByTheMetric(t *testing.T) {
	recordAuthState(appbase.NewRouterBase(appbase.Config{RawAuthTokens: ","}, []string{"/health"}))
	require.Equal(t, 1.0, testutil.ToFloat64(ingestAuthMisconfigured), "a list without a token is a missing token")
}
