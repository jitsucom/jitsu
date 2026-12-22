package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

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

func TestSpecPendingMarkerAndRollback(t *testing.T) {
	for _, secret := range []string{"", "sync-runtime"} {
		cfg := reverseTestConfig()
		cfg.SyncRuntimeSecret = secret
		runner := &JobRunner{config: cfg, clientset: fake.NewClientset(), namespace: "default", taskStatusCh: make(chan *TaskStatus, 5)}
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
			var marker string
			if err := runner.dbpool.QueryRow(context.Background(), "SELECT error FROM source_spec").Scan(&marker); err != nil || marker != want {
				t.Fatalf("pending marker at dispatch: %q, %v", marker, err)
			}
			pod, err := runner.clientset.CoreV1().Pods("default").Get(context.Background(), result.TaskID, metav1.GetOptions{})
			if err != nil || pod.Annotations["specMarker"] != marker {
				t.Fatalf("spec pod does not carry the dispatched marker: %v", err)
			}
			ctx := context.Background()
			manager.dbpool = runner.dbpool
			if _, err := runner.dbpool.Exec(ctx, `UPDATE source_spec SET timestamp=now()-interval '2 hours';
				INSERT INTO source_spec(package,version,error,timestamp) VALUES
				('gone','1','pending:syncctl:missing',now()-interval '2 hours'),
				('recent','1','pending:syncctl:new',now()),
				('legacy','1','pending',now()-interval '2 hours')`); err != nil {
				t.Fatal(err)
			}
			if err := manager.cleanupOrphanedSpecs(); err != nil {
				t.Fatal(err)
			}
			var kept, gone int
			if err := runner.dbpool.QueryRow(ctx, `SELECT count(*) FILTER (WHERE error <> 'retry:syncctl'), count(*) FILTER (WHERE package='gone' AND error='retry:syncctl') FROM source_spec`).Scan(&kept, &gone); err != nil || kept != 3 || gone != 1 {
				t.Fatalf("sweep: kept %d, missing pod markers %d, err %v", kept, gone, err)
			}
			for _, force := range []string{"false", "true"} {
				next := httptest.NewRecorder()
				router.ServeHTTP(next, httptest.NewRequest("GET", "/spec?package=airbyte/source-test&version=1&force="+force, nil))
				var reply struct {
					OK     bool
					Cached bool
					TaskID string
				}
				if err := json.Unmarshal(next.Body.Bytes(), &reply); err != nil || !reply.OK || reply.Cached != (force == "false") || (reply.TaskID != "") != (force == "true") {
					t.Fatalf("force=%s response %s", force, next.Body)
				}
			}
			// Roll back credentials while the forced attempt is still pending.
			var previous string
			if err := runner.dbpool.QueryRow(ctx, "SELECT error FROM source_spec WHERE package='airbyte/source-test'").Scan(&previous); err != nil {
				t.Fatal(err)
			}
			cfg.SyncRuntimeSecret = ""
			cfg.DatabaseURL = "inline-db"
			replacement := httptest.NewRecorder()
			router.ServeHTTP(replacement, httptest.NewRequest("GET", "/spec?package=airbyte/source-test&version=1&force=true", nil))
			var reply struct {
				TaskID        string
				PendingMarker string
			}
			if err := json.Unmarshal(replacement.Body.Bytes(), &reply); err != nil || reply.TaskID == "" || reply.PendingMarker != db.SpecPendingMarker(reply.TaskID) {
				t.Fatalf("unexpected rollback response %s", replacement.Body)
			}
			replacementPod, err := runner.clientset.CoreV1().Pods("default").Get(ctx, reply.TaskID, metav1.GetOptions{})
			if err != nil {
				t.Fatal(err)
			}
			var inline, managed bool
			for _, c := range replacementPod.Spec.Containers {
				if c.Name == "sidecar" {
					for _, env := range c.Env {
						if env.Name == "DATABASE_URL" {
							inline = env.Value == "inline-db" && env.ValueFrom == nil
						}
						if env.Name == "SPEC_POD_NAME" {
							managed = env.ValueFrom.FieldRef.FieldPath == "metadata.name"
						}
					}
				}
			}
			if !inline || !managed {
				t.Fatalf("replacement inline=%v managed=%v", inline, managed)
			}
			if err := db.ClearPendingSpec(runner.dbpool, "airbyte/source-test", "1", previous); err != nil {
				t.Fatal(err)
			}
			if err := db.VerifySpecReservation(runner.dbpool, "airbyte/source-test", "1", reply.TaskID); err != nil {
				t.Fatal(err)
			}
			if err := db.FinishPendingSpec(runner.dbpool, "airbyte/source-test", "1", reply.TaskID, `{"ok":true}`, time.Now(), ""); err != nil {
				t.Fatal(err)
			}
			var ok bool
			if err := runner.dbpool.QueryRow(ctx, "SELECT specs->>'ok'='true' FROM source_spec WHERE package='airbyte/source-test'").Scan(&ok); err != nil || !ok {
				t.Fatalf("missing replacement result: %v", err)
			}
			// The prior result committed after Console observed the marker.
			forced := httptest.NewRecorder()
			router.ServeHTTP(forced, httptest.NewRequest("GET", "/spec?package=airbyte/source-test&version=1&force=true&replaceManaged=true", nil))
			var fresh struct {
				TaskID        string
				PendingMarker string
			}
			if err := json.Unmarshal(forced.Body.Bytes(), &fresh); err != nil || fresh.TaskID == "" || fresh.PendingMarker != db.SpecPendingMarker(fresh.TaskID) {
				t.Fatalf("late force response %s", forced.Body)
			}
			if err := db.VerifySpecReservation(runner.dbpool, "airbyte/source-test", "1", fresh.TaskID); err != nil {
				t.Fatal(err)
			}
			direct := httptest.NewRecorder()
			router.ServeHTTP(direct, httptest.NewRequest("GET", "/spec?package=gone&version=1", nil))
			var retry struct {
				TaskID        string
				PendingMarker string
			}
			if err := json.Unmarshal(direct.Body.Bytes(), &retry); err != nil || retry.TaskID == "" || retry.PendingMarker != db.SpecPendingMarker(retry.TaskID) {
				t.Fatalf("direct retry response %s", direct.Body)
			}
			if err := db.VerifySpecReservation(runner.dbpool, "gone", "1", retry.TaskID); err != nil {
				t.Fatal(err)
			}
		}
		if result.Marker != want {
			t.Errorf("marker %q, want %q", result.Marker, want)
		}
	}
}

func TestSpecCreateTimeout(t *testing.T) {
	for _, persisted := range []bool{false, true} {
		client := fake.NewClientset()
		runner := &JobRunner{clientset: client, namespace: "default"}
		pod := &v1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "source-spec", Namespace: "default", Annotations: map[string]string{}}}
		client.PrependReactor("create", "pods", func(a ktesting.Action) (bool, runtime.Object, error) {
			saved := a.(ktesting.CreateAction).GetObject().(*v1.Pod).DeepCopy()
			if !persisted {
				saved.Annotations["specDispatchID"] = "different-attempt"
			}
			if err := client.Tracker().Create(a.GetResource(), saved, a.GetNamespace()); err != nil {
				t.Fatal(err)
			}
			return true, nil, context.DeadlineExceeded
		})
		if err := runner.createSpecPod(context.Background(), pod); (err == nil) != persisted {
			t.Fatalf("persisted=%v, err=%v", persisted, err)
		}
	}
}
