package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jitsucom/bulker/sync-sidecar/db"
	v1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
)

func TestPreflightPodLabels(t *testing.T) {
	for _, tc := range []struct {
		name, method, path, workspace, task, syncID string
	}{
		{"check", "POST", "/check?workspaceId=owner&version=1", "owner", "check", ""},
		{"discover", "POST", "/discover?workspaceId=owner&version=1", "owner", "discover", ""},
		{"spec", "GET", "/spec?workspaceId=owner&version=1", "owner", "spec", ""},
		{"legacy check", "POST", "/check?version=1", "", "check", ""},
		{"legacy discover", "POST", "/discover?version=1", "", "discover", ""},
		{"bound discover", "POST", "/discover?syncId=sync&workspaceId=other", "owner", "", "sync"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := fake.NewClientset()
			runner := &JobRunner{config: reverseTestConfig(), clientset: client, namespace: "default", taskStatusCh: make(chan *TaskStatus, 1)}
			entry := &SyncEntry{ID: "sync", WorkspaceID: "owner", Source: SyncSourceConfig{Package: "airbyte/source-test", Version: "1"}}
			repo := testRepository{data: &SyncsData{BySyncID: map[string]*SyncEntry{entry.ID: entry}}}
			manager := &TaskManager{jobRunner: runner, appContext: &Context{syncsRepo: repo}}
			router := gin.New()
			router.POST("/check", manager.CheckHandler)
			router.POST("/discover", manager.DiscoverHandler)
			router.GET("/spec", manager.SpecHandler)
			// Neither the source wrapper nor a caller-generated storage key grants access.
			req := httptest.NewRequest(tc.method, tc.path+"&package=airbyte/source-test&storageKey=other_key", strings.NewReader(`{"source":{"workspaceId":"other","taskType":"check"}}`))
			resp := httptest.NewRecorder()
			router.ServeHTTP(resp, req)
			pods, err := client.CoreV1().Pods("default").List(context.Background(), metav1.ListOptions{})
			if resp.Code != http.StatusOK || err != nil || len(pods.Items) != 1 {
				t.Fatalf("expected one pod, response %s, list error %v", resp.Body, err)
			}
			labels := pods.Items[0].Labels
			for key, want := range map[string]string{labelWorkspaceID: tc.workspace, "jitsu.com/sync-task": tc.task, labelSyncID: tc.syncID, labelAppName: "sync-manual"} {
				if got, present := labels[key]; got != want || present != (want != "") {
					t.Errorf("label %s = %q (present %t), want %q", key, got, present, want)
				}
			}
		})
	}
}

func TestSpecPendingMarkerRequiresRuntimeSecret(t *testing.T) {
	for _, secret := range []string{"", "sync-runtime"} {
		cfg := reverseTestConfig()
		cfg.SyncRuntimeSecret = secret
		runner := &JobRunner{config: cfg, clientset: fake.NewClientset(), namespace: "default", taskStatusCh: make(chan *TaskStatus, 1)}
		if secret != "" {
			dsn := os.Getenv("SYNCCTL_TEST_DATABASE_URL")
			if dsn == "" {
				t.Skip("set SYNCCTL_TEST_DATABASE_URL to a disposable PostgreSQL database")
			}
			ctx := context.Background()
			cfg, err := pgxpool.ParseConfig(dsn)
			if err != nil {
				t.Fatal(err)
			}
			cfg.MaxConns = 1
			pool, err := pgxpool.NewWithConfig(ctx, cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer pool.Close()
			if _, err := pool.Exec(ctx, `CREATE TEMP TABLE source_spec (package text, version text, specs jsonb, timestamp timestamptz, error text, PRIMARY KEY(package,version))`); err != nil {
				t.Fatal(err)
			}
			runner.dbpool = pool
			runner.clientset.(*fake.Clientset).PrependReactor("create", "pods", func(a ktesting.Action) (bool, runtime.Object, error) {
				pod := a.(ktesting.CreateAction).GetObject().(*v1.Pod)
				var marker string
				if err := pool.QueryRow(ctx, "SELECT error FROM source_spec").Scan(&marker); err != nil || marker != db.SpecPendingMarker(pod.Name) {
					t.Fatalf("pending marker before pod creation: %q, %v", marker, err)
				}
				return false, nil, nil
			})
		}
		manager := &TaskManager{jobRunner: runner}
		router := gin.New()
		router.GET("/spec", manager.SpecHandler)
		resp := httptest.NewRecorder()
		router.ServeHTTP(resp, httptest.NewRequest("GET", "/spec?package=airbyte/source-test&version=1", nil))
		var result struct {
			TaskID string `json:"taskId"`
			Marker string `json:"pendingMarker"`
		}
		if err := json.Unmarshal(resp.Body.Bytes(), &result); err != nil || result.TaskID == "" {
			t.Fatalf("invalid spec response %s: %v", resp.Body, err)
		}
		want := ""
		if secret != "" {
			want = "pending:syncctl:" + result.TaskID
		}
		if result.Marker != want {
			t.Errorf("marker %q, want %q", result.Marker, want)
		}
	}
}
