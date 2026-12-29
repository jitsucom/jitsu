/* eslint-disable @typescript-eslint/no-unsafe-member-access --
 * Pre-existing implicit-`any` debt, exempted when the unsafe-any gate was
 * introduced for pages/api/admin (JITSU-158 action item 3). Fix the `any`
 * flows in this file, then remove this header - do not add new ones. */
import { ClickHouseError, type ClickHouseSettings } from "@clickhouse/client";
import { createRoute, getUser, verifyAdmin } from "../../../lib/api";
import { stopwatch, getClickhouseConfig } from "juava";
import { getMaintenanceClient } from "../../../lib/server/clickhouse";
import dayjs from "dayjs";
import { getServerLog } from "../../../lib/server/log";
import { getServerEnv } from "../../../lib/server/serverEnv";

const log = getServerLog("events-log-trim");

const cutoffScanSettings = {
  optimize_read_in_order: 1,
  read_in_order_use_buffering: 0,
  max_threads: 2,
  max_block_size: 8192,
  max_execution_time: 480,
};

async function getCutoffScanSettings(
  cutoffClient: ReturnType<typeof getMaintenanceClient>
): Promise<ClickHouseSettings> {
  // External servers can lack a setting or restrict the values this user may set.
  const result = await cutoffClient.query({
    query: "SELECT name, value, min, max, readonly FROM system.settings WHERE name IN {names:Array(String)}",
    query_params: { names: Object.keys(cutoffScanSettings) },
    format: "JSONEachRow",
  });
  const profile = await result.json<{
    name: keyof typeof cutoffScanSettings;
    value: string;
    min: string | null;
    max: string | null;
    readonly: number;
  }>();
  const settings: Record<string, number> = {};
  for (const setting of profile) {
    if (setting.readonly) continue;
    let target = cutoffScanSettings[setting.name];
    if (setting.max !== null) target = Math.min(target, Number(setting.max));
    // A positive execution deadline supplied by the operator can be shorter.
    if (setting.name === "max_execution_time" && Number(setting.value) > 0) {
      target = Math.min(target, Number(setting.value));
    }
    if (setting.min !== null && target < Number(setting.min)) continue;
    if (target !== Number(setting.value)) settings[setting.name] = target;
  }
  return settings;
}

const localIps = ["127.0.0.1", "0:0:0:0:0:0:0:1", "::1", "::ffff:127.0.0.1"];

export default createRoute()
  .GET({
    streaming: true,
    // GET but issues ClickHouse ALTER/DELETE statements. CronJob target;
    // skips during maintenance and retries on next tick.
    mutates: true,
  })
  .handler(async ({ req, res }) => {
    //check if coming from localhost
    const isLocalhost = localIps.includes(req.socket.remoteAddress || "");
    if (!isLocalhost) {
      log.atInfo().log("Check admin user from: " + req.socket.remoteAddress);
      const user = await getUser(res, req);
      if (!user) {
        res.status(401).send({ error: "Authorization Required" });
        return;
      }
      await verifyAdmin(user);
    }
    log.atInfo().log(`Trimming events log`);
    const serverEnv = getServerEnv();
    const clickhouse = getMaintenanceClient();
    // Allow the server-side scan deadline to expire before the HTTP timeout.
    const cutoffClient = getMaintenanceClient(9 * 60_000);
    const metricsCluster = serverEnv.CLICKHOUSE_METRICS_CLUSTER || serverEnv.CLICKHOUSE_CLUSTER;
    // Backtick-quote the cluster name: the k8s metrics cluster is `jitsu-cluster`
    // (the Altinity CRD forbids underscores), and an unquoted hyphen breaks the
    // ON CLUSTER DDL ("syntax error at -cluster").
    const onCluster = metricsCluster ? ` ON CLUSTER \`${metricsCluster}\`` : "";
    const metricsSchema = getClickhouseConfig(serverEnv).database;
    const eventsLogSize = serverEnv.EVENTS_LOG_SIZE ?? 200000;
    const sw = stopwatch();

    // Retention is enforced by a dictGet-driven TTL on events_log (see
    // events-log-init): the `events_log_cutoff` dictionary holds the newest
    // EVENTS_LOG_SIZE-th timestamp per (actorId, type, is_error), and the TTL
    // deletes anything older on merge. This cron only has to: drop the old
    // partition (hard floor), refresh the cutoffs, and re-materialize the TTL
    // on the live partitions so a moved cutoff is applied to already-merged
    // parts (background merges don't re-evaluate a part whose stored TTL says
    // "keep"). No more full-table scans or lightweight deletes.

    // 1. Hard floor: drop partitions older than the retention window.
    const dropPartitionQuery: string = `alter table events_log ${onCluster} drop partition {partition:String}`;
    const oldPartition = dayjs().subtract(2, "month").format("YYYYMM");
    try {
      await clickhouse.command({
        query: dropPartitionQuery,
        query_params: { partition: oldPartition },
        clickhouse_settings: {
          // allow to drop partitions up to 500gb in size
          max_partition_size_to_drop: 536870912000,
        },
      });
      log.atInfo().log(`Dropped partition ${oldPartition}`);
    } catch (e: any) {
      log.atDebug().withCause(e).log(`Failed to drop partition ${oldPartition}`);
    }

    // Collect failures of the retention-critical steps so the cron can retry.
    // (Dropping the floor partition is best-effort and not counted.)
    const errors: string[] = [];

    // 2. Recompute the per-entity retention cutoffs: the timestamp of the
    //    EVENTS_LOG_SIZE-th newest row per entity, only for entities over the
    //    cap. Build into the staging table and EXCHANGE it into place so the
    //    live events_log_cutoff_src is replaced atomically — a transient failure
    //    here never leaves it empty (which the dictionary's LIFETIME reload
    //    would otherwise pick up, pausing retention). Reload/materialize below
    //    run only if this succeeds, so the dictionary keeps the last-good
    //    cutoffs on failure.
    //    NOTE: single-shard assumption — the INSERT..SELECT reads events_log on
    //    the node it runs on; a sharded events_log would need a per-shard
    //    recompute (e.g. via a Distributed/cluster read).
    let cutoffsRecomputed = false;
    try {
      await clickhouse.command({ query: `truncate table events_log_cutoff_staging${onCluster}` });
      // Reading the primary key backwards supplies newest-first timestamps within
      // each actor/type. LIMIT BY maintains a separate counter for each error flag,
      // even when error and non-error rows are interleaved across read blocks.
      // A non-positive or fractional rank previously matched no rows, leaving staging empty.
      if (Number.isSafeInteger(eventsLogSize) && eventsLogSize > 0) {
        const insertCutoffs = (settings: ClickHouseSettings) =>
          cutoffClient.command({
            query: `insert into events_log_cutoff_staging
                  select actorId, type, toUInt8(level = 'error') as is_error, timestamp as cutoff
                  from events_log
                  where not throwIf(getSetting('timeout_overflow_mode') = 'break'
                                    and (getSetting('max_execution_time') > 0 or getSetting('max_estimated_execution_time') > 0),
                                    'A retention scan with an active deadline must throw on timeout')
                  order by actorId desc, type desc, timestamp desc
                  limit {offset:UInt64}, 1 by actorId, type, is_error`,
            query_params: { offset: eventsLogSize - 1 },
            clickhouse_settings: { ...settings, wait_end_of_query: 1 },
          });
        const settings: ClickHouseSettings = {
          ...(await getCutoffScanSettings(cutoffClient)),
          timeout_overflow_mode: "throw",
        };
        // A load balancer may route discovery and INSERT to different versions or profiles.
        // Each retry removes an HTTP setting rejected before execution.
        for (;;) {
          try {
            await insertCutoffs(settings);
            break;
          } catch (error) {
            if (!(error instanceof ClickHouseError) || !["115", "452"].includes(error.code)) throw error;
            const rejected = Object.keys(settings).find(name => error.message.includes(name));
            if (!rejected) throw error;
            delete settings[rejected];
            // The target can also have a shorter default deadline than the discovery node.
            delete settings.max_execution_time;
          }
        }
      }
      await clickhouse.command({
        query: `exchange tables events_log_cutoff_src and events_log_cutoff_staging${onCluster}`,
      });
      cutoffsRecomputed = true;
      log.atInfo().log(`Recomputed events_log_cutoff_src`);
    } catch (e: any) {
      log.atError().withCause(e).log(`Failed to recompute cutoffs; keeping last-good values`);
      errors.push(`recompute cutoffs: ${e.message}`);
    }

    if (cutoffsRecomputed) {
      // 3. Reload the cutoff dictionary from the freshly computed source table.
      //    Qualify the dictionary name: SYSTEM RELOAD DICTIONARY ON CLUSTER does
      //    not propagate the session's default database (unlike ALTER ... ON
      //    CLUSTER), so an unqualified name resolves to `default` on each node.
      try {
        await clickhouse.command({
          query: `system reload dictionary${onCluster} ${metricsSchema}.events_log_cutoff`,
        });
        log.atInfo().log(`Reloaded events_log_cutoff dictionary`);
      } catch (e: any) {
        log.atError().withCause(e).log(`Failed to reload events_log_cutoff dictionary`);
        errors.push(`reload dictionary: ${e.message}`);
      }

      // 4. Enforce the cap by re-materializing the TTL on the current month's
      //    partition only. MATERIALIZE TTL rewrites the partition's parts, so
      //    doing it for the previous month every run is costly for little gain:
      //    that data is about to be removed by the DROP PARTITION floor anyway,
      //    and reads only ever take the newest rows. The current partition is
      //    where active growth happens and the cap actually needs enforcing.
      //    Async (mutations_sync=0); allow_suspicious_ttl_expressions and
      //    allow_nondeterministic_mutations are required because the TTL uses dictGet.
      const materializeQuery: string = `alter table events_log ${onCluster} materialize TTL in partition {partition:String}`;
      const partition = dayjs().format("YYYYMM");
      try {
        await clickhouse.command({
          query: materializeQuery,
          query_params: { partition },
          clickhouse_settings: {
            allow_suspicious_ttl_expressions: 1,
            allow_nondeterministic_mutations: 1,
            mutations_sync: "0",
          },
        });
        log.atInfo().log(`Materialized TTL on partition ${partition}`);
      } catch (e: any) {
        log.atError().withCause(e).log(`Failed to materialize TTL on partition ${partition}`);
        errors.push(`materialize TTL ${partition}: ${e.message}`);
      }
    } else {
      log.atError().log(`Skipping dictionary reload and TTL materialize because cutoff recompute failed`);
    }

    if (errors.length > 0) {
      log.atError().log(`Events log trim finished with ${errors.length} error(s) in ${sw.elapsedPretty()}`);
      res.status(500).json({ status: "error", errors });
      return;
    }
    log.atInfo().log(`Events log trim issued in ${sw.elapsedPretty()}`);
    res.json({ status: "ok" });
    return;
  })
  .toNextApiHandler();
export const config = {
  maxDuration: 600,
};
