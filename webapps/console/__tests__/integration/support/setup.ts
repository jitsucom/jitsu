/* eslint-disable no-restricted-properties -- this file's job is to WRITE the
   baseline process.env before lib/server modules (serverEnv included) load;
   it cannot go through serverEnv. */
import { afterAll, afterEach, inject } from "vitest";
import { Client } from "pg";
import { createClient } from "@clickhouse/client";
import { randomBytes } from "node:crypto";
import { server, passthroughPrefixes, startMsw } from "./msw";

// Per-test-file setup. Runs in the worker fork BEFORE the test file's module
// graph is imported — that ordering is what makes the harness work: lib/server
// modules snapshot env and build singletons at import time (db.ts freezes
// DATABASE_URL into `global["singletons_*"]` on first import, clickhouse.ts
// builds its client from serverEnv), so everything below must be in place
// before any test file import of lib/** evaluates.
//
// IMPORTANT: no static lib/** imports in this file (the dynamic import below
// runs after the env baseline is set, which is safe).
//
// Isolation model: vitest's forks pool with isolate:true gives every test file
// its own process. This file claims a fresh Postgres database (cloned from the
// template built in global-setup.ts) and a fresh ClickHouse database for that
// process; the env assignments die with the fork, so nothing leaks between
// files. Per-test env overrides inside a file use vi.stubEnv (auto-restored via
// unstubEnvs:true in vitest.config.ts).

const runId = "t" + randomBytes(6).toString("hex");
const pgUrlBase = inject("pgUrlBase");
const chUrl = inject("chUrl");
const pgDb = `console_${runId}`;
const chDb = `metrics_${runId}`;

// A fresh fork has no singletons, but be defensive about juava's global cache.
for (const key of Object.keys(global).filter(k => k.startsWith("singletons_"))) {
  delete (global as any)[key];
}

// Claim Postgres: clone the sealed template (~100–200ms). The advisory lock
// serializes concurrent CREATE DATABASE ... TEMPLATE across parallel forks.
{
  const admin = new Client({ connectionString: inject("pgAdminUrl") });
  await admin.connect();
  try {
    await admin.query("select pg_advisory_lock(4290)");
    try {
      await admin.query(`create database "${pgDb}" template "${inject("pgTemplateDb")}"`);
    } finally {
      await admin.query("select pg_advisory_unlock(4290)");
    }
  } finally {
    await admin.end();
  }
}

// Baseline env. Everything a module-level getServerEnv() snapshot may read must
// be correct here; call-time readers can additionally be overridden per test
// with vi.stubEnv (getServerEnv re-parses per call under vitest — see the
// VITEST check in lib/server/serverEnv.ts).
process.env.DATABASE_URL = `${pgUrlBase}/${pgDb}?schema=newjitsu`;
process.env.CLICKHOUSE_URL = chUrl;
process.env.CLICKHOUSE_DATABASE = chDb;
process.env.CLICKHOUSE_METRICS_SCHEMA = chDb; // getClickhouseConfig prefers this over CLICKHOUSE_DATABASE
// The container runs an unauthenticated `default` user over plain HTTP. A
// developer's root .env.local carries real ClickHouse settings, and
// getClickhouseConfig (libs/juava/src/clickhouse.ts) would send those to the
// container — every ClickHouse-backed test then fails locally with
// "Authentication failed" while CI (no such env) passes. Drop everything the
// harness doesn't set itself, so it is the only source of connection settings.
// Note the reader uses CLICKHOUSE_USERNAME; CLICKHOUSE_USER is a legacy spelling
// that appears in local envs and is cleared for good measure.
for (const v of [
  "CLICKHOUSE_HOST",
  "CLICKHOUSE_USER",
  "CLICKHOUSE_USERNAME",
  "CLICKHOUSE_PASSWORD",
  "CLICKHOUSE_CUTOFF_USERNAME",
  "CLICKHOUSE_CUTOFF_PASSWORD",
  "CLICKHOUSE_MAINTENANCE_USERNAME",
  "CLICKHOUSE_MAINTENANCE_PASSWORD",
  "CLICKHOUSE_SSL",
]) {
  delete process.env[v];
}
// The per-address limits trust X-Real-IP unless this is false (a directly reachable console, as in the Compose file). The tests
// tell clients apart by that header, so a developer's own value must not decide whether they pass.
process.env.AUTH_TRUST_X_REAL_IP = "true";
process.env.JWT_SECRET = "test-jwt-secret";
process.env.NEXTAUTH_SECRET = "test-nextauth-secret";
// audit-log.ts snapshots this at import time
process.env.CONSOLE_ENABLE_AUDIT_LOG = "true";
// telemetry.ts snapshots at import time; keep both paths off so no test fires
// telemetry HTTP in the background
process.env.JITSU_DISABLE_ANONYMOUS_TELEMETRY = "1";
delete process.env.JITSU_PRODUCT_TELEMETRY_HOST;
delete process.env.EE_CONNECTION; // isEEAvailable() → false, EE quota checks skipped
delete process.env.SYNC_ALLOWED_IMAGE_PREFIXES;
delete process.env.SYNC_DENIED_IMAGES;
// Fake hosts for external services — every request to them must have an MSW handler
process.env.SYNCCTL_URL = "http://syncctl.test.local";
process.env.BULKER_URL = "http://bulker.test.local";
process.env.FUNCTIONS_SERVER_URL_TEMPLATE = "http://fs-${workspaceId}.test.local";
process.env.JITSU_PUBLIC_URL = "http://console.test.local";

// Claim ClickHouse: the same DDL the admin/events-log-init route runs in prod
// (database + events_log/task_log/dead_letter + retention machinery), pointed
// at this file's database. Imported dynamically — env above is already final.
{
  const { initEventsLogTables } = await import("../../../lib/server/clickhouse-init");
  const chAdmin = createClient({ url: chUrl });
  try {
    await initEventsLogTables({ clickhouse: chAdmin, database: chDb, username: "default", password: "" });
    // The metrics pipeline has no code counterpart (prisma/metrics.sql is
    // cluster-only DDL applied manually in prod) — recreate it here with
    // ON CLUSTER dropped and the replicated engine de-replicated.
    for (const statement of [
      `create table ${chDb}.metrics
         (
           timestamp DateTime, messageId String,
           workspaceId LowCardinality(String), streamId LowCardinality(String),
           connectionId LowCardinality(String), functionId LowCardinality(String),
           destinationId LowCardinality(String), status LowCardinality(String),
           events Int64, eventIndex UInt32
         ) ENGINE = Null`,
      `create table ${chDb}.mv_metrics
         (
           timestamp DateTime,
           workspaceId LowCardinality(String), streamId LowCardinality(String),
           connectionId LowCardinality(String), functionId LowCardinality(String),
           destinationId LowCardinality(String), status LowCardinality(String),
           events AggregateFunction(sum, Int64)
         ) engine = AggregatingMergeTree()
         ORDER BY (timestamp, workspaceId, streamId, connectionId, functionId, destinationId, status)`,
      `CREATE MATERIALIZED VIEW ${chDb}.to_mv_metrics TO ${chDb}.mv_metrics
         AS SELECT
           date_trunc('minute', timestamp) as timestamp,
           workspaceId, streamId, connectionId, functionId, destinationId, status,
           sumState(events) AS events
         FROM ${chDb}.metrics
         GROUP BY timestamp, workspaceId, streamId, connectionId, functionId, destinationId, status`,
    ]) {
      await chAdmin.command({ query: statement });
    }
  } finally {
    await chAdmin.close();
  }
}

passthroughPrefixes.push(chUrl);
startMsw();
afterEach(() => server.resetHandlers());
afterAll(() => server.close());
