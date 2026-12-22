package db

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jitsucom/bulker/jitsubase/utils"
)

// Connector output can be tens of megabytes and is shown to whoever ran the task (check, discover and spec
// results, task history, the log viewer, alerts). Every free-text value written below is bounded here, the single
// place both the sidecar and the sync controller store it through. The one exception is source_task.description,
// which holds the per-stream statistics as JSON read by the console: its connector text (each stream's error) is
// bounded where the JSON is built (sidecar read.go), so the JSON stays valid.
const (
	// MaxStoredTextBytes bounds a stored status, error or description.
	MaxStoredTextBytes = 2048
	// MaxLogLineBytes bounds one task-log line.
	MaxLogLineBytes = 4096
)

func boundText(s string) string {
	s, _ = utils.TruncateUTF8(s, MaxStoredTextBytes)
	return s
}

// BoundLogLine bounds one task-log line. Exported for the sidecar's ClickHouse log path, which does not go
// through InsertTaskLog.
func BoundLogLine(s string) string {
	s, _ = utils.TruncateUTF8(s, MaxLogLineBytes)
	return s
}

// defaultExecTimeout caps every short metadata write end-to-end (pool wait +
// connect + write + ack + server execution). The pool's statement_timeout
// bounds only server-side execution; this complements it so a wedged TCP
// socket, a stuck pool acquire, or a never-returning ack can't block the
// caller indefinitely. CleanupTaskLogs (a windowed DELETE that can run
// minutes on busy installations) is intentionally not wrapped — it keeps
// using context.Background.
const defaultExecTimeout = 2 * time.Minute

// execTimeout is the shared wrapper for the short writes below. Centralising
// it keeps the 17 call sites identical and makes the timeout policy
// adjustable in one place.
func execTimeout(dbpool *pgxpool.Pool, sql string, args ...any) error {
	ctx, cancel := context.WithTimeout(context.Background(), defaultExecTimeout)
	defer cancel()
	_, err := dbpool.Exec(ctx, sql, args...)
	return err
}

const (
	upsertSpecSQL = `INSERT INTO source_spec as s (package, version, specs, timestamp, error ) VALUES ($1, $2, $3, $4, $5)
ON CONFLICT ON CONSTRAINT source_spec_pkey DO UPDATE SET specs = $3, timestamp = $4, error=$5 where s.specs is null
	AND coalesce(s.error,'') NOT LIKE 'pending:syncctl:%' AND s.error IS DISTINCT FROM 'retry:syncctl'`

	insertSpecErrorSQL = `INSERT INTO source_spec as s (package, version, timestamp, error ) VALUES ($1, $2, $3, $4)
ON CONFLICT ON CONSTRAINT source_spec_pkey DO UPDATE SET timestamp = $3, error=$4 where s.specs is null
	AND coalesce(s.error,'') NOT LIKE 'pending:syncctl:%' AND s.error IS DISTINCT FROM 'retry:syncctl'`

	upsertCatalogStatusSQL = `INSERT INTO source_catalog (package, version, key, timestamp, status, description) VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT ON CONSTRAINT source_catalog_pkey DO UPDATE SET timestamp = $4, status=$5, description=$6`

	upsertRunningCatalogStatusSQL = `INSERT INTO source_catalog as sc (package, version, key, timestamp, status, description) VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT ON CONSTRAINT source_catalog_pkey DO UPDATE SET timestamp = $4, status=$5, description=$6 where sc.status = 'RUNNING'`

	upsertCatalogSuccessSQL = `INSERT INTO source_catalog (package, version, key, catalog, timestamp, status, description) VALUES ($1, $2, $3, $4, $5, $6, $7)
ON CONFLICT ON CONSTRAINT source_catalog_pkey DO UPDATE SET catalog=$4, timestamp = $5, status=$6, description=$7`

	upsertStateSQL = `INSERT INTO source_state (sync_id, stream, state, timestamp) VALUES ($1, $2, $3, $4)
ON CONFLICT ON CONSTRAINT source_state_pkey DO UPDATE SET state=$3, timestamp = $4`

	upsertTaskDescriptionAndErrorSQL = `INSERT INTO source_task (sync_id, task_id, package, version, started_at, updated_at, status, description, error) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
ON CONFLICT ON CONSTRAINT source_task_pkey DO UPDATE SET updated_at=$6, status = $7, description=$8, error=$9`

	upsertTaskErrorSQL = `INSERT INTO source_task (sync_id, task_id, package, version, started_at, updated_at, status, error) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT ON CONSTRAINT source_task_pkey DO UPDATE SET updated_at=$6, status = $7, error=$8`

	upsertRunningTaskSQL = `INSERT INTO source_task as st (sync_id, task_id, package, version, started_at, updated_at, status, error, started_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
ON CONFLICT ON CONSTRAINT source_task_pkey DO UPDATE SET updated_at=$6, status = $7, error=$8, started_by=$9 where st.status = 'RUNNING'`

	updateRunningTaskDateSQL = `UPDATE source_task SET updated_at=$2 where task_id=$1 and status = 'RUNNING'`

	updateRunningTaskMetricsSQL = `UPDATE source_task SET updated_at=$2, metrics=$3 where task_id=$1 and status = 'RUNNING'`

	updateRunningTaskStatusSQL = `UPDATE source_task SET status=$2 where task_id=$1 and status = 'RUNNING'`

	upsertCheckSQL = `INSERT INTO source_check (package, version, key, status, description, timestamp) VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT ON CONSTRAINT source_check_pkey DO UPDATE SET status = $4, description=$5, timestamp=$6`

	insertCheckErrorSQL = `INSERT INTO source_check (package, version, key, status, description, timestamp) VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT ON CONSTRAINT source_check_pkey DO NOTHING`

	insertIntoTaskLog = `INSERT INTO task_log (id, level, logger, message, sync_id, task_id, timestamp) VALUES ($1, $2, $3, $4, $5, $6, $7)`

	closeStaleTasksSQL = `UPDATE source_task SET status = 'FAILED', error = 'The sync task was interrupted unexpectedly. Please contact support@jitsu.com' WHERE status = 'RUNNING' AND updated_at < $1`

	// cleanupTaskLogsSQL deletes rows from source_task per sync_id retention.
	// Semantics match the per-sync logic that used to live in
	// webapps/console/lib/server/sync.ts cleanupTasksLogs (run on every
	// /sources/run hit): keep at least the newest $1 rows per sync, AND keep
	// anything younger than now() - $2 seconds; delete only rows that fail
	// BOTH conditions.
	//   $1 - number of rows to keep per sync (e.g. 3000)
	//   $2 - retention age in seconds   (e.g. 60 * 86400 = 60 days)
	//
	// Uses ROW_NUMBER() in a CTE so we only rank up to $1+1 rows per sync.
	// Requires index (sync_id, started_at DESC) on source_task for the
	// window function to be index-only; otherwise this scans the whole
	// table every tick.
	cleanupTaskLogsSQL = `
WITH ranked AS (
    SELECT
        task_id, sync_id, started_at,
        ROW_NUMBER() OVER (PARTITION BY sync_id ORDER BY started_at DESC) AS rn
    FROM source_task
),
cutoffs AS (
    SELECT
        sync_id,
        MAX(CASE WHEN rn = $1 + 1 THEN started_at END) AS nth_started_at
    FROM ranked
    WHERE rn <= $1 + 1
    GROUP BY sync_id
)
DELETE FROM source_task t
USING cutoffs c
WHERE t.sync_id    = c.sync_id
  -- Retained delivery still needs its original task for explicit refresh, even
  -- after failure/cancellation. Do not depend on optional Reverse ETL tables here.
  AND NOT (t.package='jitsu/retl-runner' AND (
      t.status IN ('RUNNING','PENDING','WAITING')
      OR t.metrics->'reverseRecovery'->>'runId' IS NOT NULL))
  -- Skip syncs that have <= keepPerSync rows total. The (rn = $1 + 1)
  -- row doesn't exist for them, so MAX returns NULL. Legacy semantics
  -- (OFFSET keepPerSync LIMIT 1 returning no row → NULL cutoff →
  -- comparison evaluates FALSE) kept all their rows regardless of age;
  -- preserve that here by short-circuiting before GREATEST sees NULL.
  AND c.nth_started_at IS NOT NULL
  AND t.started_at < GREATEST(
      c.nth_started_at,
      now() - make_interval(secs => $2)
  )`
)

func UpsertSpec(dbpool *pgxpool.Pool, packageName, packageVersion, specs any, timestamp time.Time, error string) error {
	return execTimeout(dbpool, upsertSpecSQL, packageName, packageVersion, specs, timestamp, boundText(error))
}

// SpecConfigExitCode (EX_CONFIG) signals a database failure in the trusted
// spec sidecar, independent of the connector's exit code or error text.
const SpecConfigExitCode = 78

func SpecPendingMarker(podName string) string {
	return "pending:syncctl:" + podName
}

// Serialize dispatch and completion by package/version, including on a cold
// cache where there is no row to lock. A fast sidecar must wait for the
// dispatch transaction to commit before looking for its marker.
func withSpecLock(pool *pgxpool.Pool, pkg, version string, fn func(context.Context, pgx.Tx) error) error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))`, pkg, version); err != nil {
			return err
		}
		return fn(ctx, tx)
	})
}

// ErrSpecCached indicates another dispatch won the cache miss.
var ErrSpecCached = errors.New("spec already cached or in progress")

// Roll back the reservation if Kubernetes rejects the Pod. A failed forced
// refresh must leave the existing result or in-flight attempt intact.
func DispatchSpec(pool *pgxpool.Pool, pkg, version, pod string, force bool, create func(context.Context) error) error {
	return withSpecLock(pool, pkg, version, func(ctx context.Context, tx pgx.Tx) error {
		// Age alone cannot prove that the current Pod has stopped.
		tag, err := tx.Exec(ctx, `INSERT INTO source_spec AS s (package,version,specs,timestamp,error)
			VALUES ($1,$2,NULL,now(),$3) ON CONFLICT (package,version)
			DO UPDATE SET specs=NULL,timestamp=now(),error=$3
			WHERE $4::boolean OR (s.specs IS NULL AND s.error='retry:syncctl')`, pkg, version, SpecPendingMarker(pod), force)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return ErrSpecCached
		}
		return create(ctx)
	})
}

// VerifySpecReservation waits for dispatch to commit and checks that this
// connection actually points at the controller's database. A ping alone can
// succeed against another installation with an identical schema.
func VerifySpecReservation(pool *pgxpool.Pool, pkg, version, pod string) error {
	return withSpecLock(pool, pkg, version, func(ctx context.Context, tx pgx.Tx) error {
		var found int
		return tx.QueryRow(ctx, `SELECT 1 FROM source_spec WHERE package=$1 AND version=$2
			AND specs IS NULL AND error=$3`, pkg, version, SpecPendingMarker(pod)).Scan(&found)
	})
}

// Only the current attempt may complete a controller-owned pending row.
func FinishPendingSpec(pool *pgxpool.Pool, pkg, version, pod string, specs any, timestamp time.Time, message string) error {
	write := func(value any, description string) error {
		return withSpecLock(pool, pkg, version, func(ctx context.Context, tx pgx.Tx) error {
			_, err := tx.Exec(ctx, `UPDATE source_spec SET specs=$4,timestamp=$5,error=$6
				WHERE package=$1 AND version=$2 AND specs IS NULL AND error=$3`,
				pkg, version, SpecPendingMarker(pod), value, timestamp, boundText(description))
			return err
		})
	}
	if message == "pending" || message == "retry:syncctl" || strings.HasPrefix(message, "pending:syncctl:") {
		message = "connector error: " + message
	}
	err := write(specs, message)
	// Class 22 is a data exception (e.g. a NUL in JSONB). Retrying the
	// same connector output cannot fix it. Store a safe terminal error in
	// a fresh transaction, still conditioned on this attempt's marker.
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && strings.HasPrefix(pgErr.Code, "22") {
		return write(nil, "connector returned invalid spec data")
	}
	return err
}

// Keep a row so a delayed inline RPC response cannot reinsert a bare
// pending marker after this attempt was released. The next managed dispatch
// claims the retry under the same lock as a cold cache miss.
func ClearPendingSpec(pool *pgxpool.Pool, pkg, version, marker string) error {
	if marker == "" {
		marker = "pending"
	}
	return withSpecLock(pool, pkg, version, func(ctx context.Context, tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE source_spec SET error='retry:syncctl',timestamp=now() WHERE package=$1 AND version=$2 AND specs IS NULL
			AND error=$3`, pkg, version, marker)
		return err
	})
}

func InsertSpecError(dbpool *pgxpool.Pool, packageName, packageVersion string, timestamp time.Time, error string) error {
	return execTimeout(dbpool, insertSpecErrorSQL, packageName, packageVersion, timestamp, boundText(error))
}

func UpsertCatalogStatus(dbpool *pgxpool.Pool, packageName, packageVersion, storageKey string, timestamp time.Time, status, description string) error {
	return execTimeout(dbpool, upsertCatalogStatusSQL, packageName, packageVersion, storageKey, timestamp, status, boundText(description))
}

func UpsertRunningCatalogStatus(dbpool *pgxpool.Pool, packageName, packageVersion, storageKey string, timestamp time.Time, status, description string) error {
	return execTimeout(dbpool, upsertRunningCatalogStatusSQL, packageName, packageVersion, storageKey, timestamp, status, boundText(description))
}

func UpsertCatalogSuccess(dbpool *pgxpool.Pool, packageName, packageVersion, storageKey string, catalog any, timestamp time.Time, status, description string) error {
	return execTimeout(dbpool, upsertCatalogSuccessSQL, packageName, packageVersion, storageKey, catalog, timestamp, status, boundText(description))
}

func UpsertState(dbpool *pgxpool.Pool, syncId, stream string, state any, timestamp time.Time) error {
	return execTimeout(dbpool, upsertStateSQL, syncId, stream, state, timestamp)
}

func UpsertTaskDescriptionAndError(dbpool *pgxpool.Pool, syncId, taskId, packageName, packageVersion string, startedAt time.Time, status, description, error string) error {
	return execTimeout(dbpool, upsertTaskDescriptionAndErrorSQL, syncId, taskId, packageName, packageVersion, startedAt, time.Now(), status, description, boundText(error))
}

func UpsertTaskError(dbpool *pgxpool.Pool, syncId, taskId, packageName, packageVersion string, startedAt time.Time, status, error string) error {
	return execTimeout(dbpool, upsertTaskErrorSQL, syncId, taskId, packageName, packageVersion, startedAt, time.Now(), status, boundText(error))
}

func UpsertRunningTask(dbpool *pgxpool.Pool, syncId, taskId, packageName, packageVersion string, startedAt time.Time, status, error, startedBy string) error {
	return execTimeout(dbpool, upsertRunningTaskSQL, syncId, taskId, packageName, packageVersion, startedAt, time.Now(), status, boundText(error), startedBy)
}

func UpdateRunningTaskDate(dbpool *pgxpool.Pool, taskId string) error {
	return execTimeout(dbpool, updateRunningTaskDateSQL, taskId, time.Now())
}

func UpdateRunningTaskMetrics(dbpool *pgxpool.Pool, taskId string, metrics map[string]any) error {
	return execTimeout(dbpool, updateRunningTaskMetricsSQL, taskId, time.Now(), metrics)
}

func UpdateRunningTaskStatus(dbpool *pgxpool.Pool, taskId, status string) error {
	return execTimeout(dbpool, updateRunningTaskStatusSQL, taskId, status)
}

func UpsertCheck(dbpool *pgxpool.Pool, packageName, packageVersion, storageKey, status, description string, timestamp time.Time) error {
	return execTimeout(dbpool, upsertCheckSQL, packageName, packageVersion, storageKey, status, boundText(description), timestamp)
}

func InsertCheckError(dbpool *pgxpool.Pool, packageName, packageVersion, storageKey, status, description string, timestamp time.Time) error {
	return execTimeout(dbpool, insertCheckErrorSQL, packageName, packageVersion, storageKey, status, boundText(description), timestamp)
}

func InsertTaskLog(dbpool *pgxpool.Pool, id, level, logger, message, syncId, taskId string, timestamp time.Time) error {
	return execTimeout(dbpool, insertIntoTaskLog, id, level, logger, BoundLogLine(message), syncId, taskId, timestamp)
}

func CloseStaleTasks(dbpool *pgxpool.Pool, timestamp time.Time) error {
	return execTimeout(dbpool, closeStaleTasksSQL, timestamp)
}

// CleanupTaskLogs prunes source_task per-sync retention. See cleanupTaskLogsSQL.
//
//	keepPerSync - newest N rows per sync that are always kept (e.g. 3000)
//	maxAge      - rows older than now() - maxAge are deleted, except as
//	              preserved by the keepPerSync floor
//
// Returns rows deleted.
func CleanupTaskLogs(dbpool *pgxpool.Pool, keepPerSync int, maxAge time.Duration) (int64, error) {
	tag, err := dbpool.Exec(context.Background(), cleanupTaskLogsSQL, keepPerSync, int64(maxAge.Seconds()))
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}
