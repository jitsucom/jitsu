import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@clickhouse/client", () => ({ createClient: (config: unknown) => config }));

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("CLICKHOUSE_URL", "http://runtime:reader@localhost:8123/test");
  for (const scope of ["CUTOFF", "MAINTENANCE"]) {
    vi.stubEnv(`CLICKHOUSE_${scope}_USERNAME`, undefined);
    vi.stubEnv(`CLICKHOUSE_${scope}_PASSWORD`, undefined);
  }
});

it("keeps the existing URL credentials when no separate credentials are supplied", async () => {
  const ch = await import("../../lib/server/clickhouse");
  const runtime = { username: "runtime", password: "reader" };
  expect(ch.maintenanceClickhouse).toMatchObject(runtime);
  expect(ch.cutoffCredentials()).toEqual(runtime);
});

it("keeps runtime, trim scan, DDL and dictionary credentials separate", async () => {
  vi.stubEnv("CLICKHOUSE_MAINTENANCE_USERNAME", "maintenance");
  vi.stubEnv("CLICKHOUSE_MAINTENANCE_PASSWORD", "ddl");
  vi.stubEnv("CLICKHOUSE_CUTOFF_USERNAME", "source");
  vi.stubEnv("CLICKHOUSE_CUTOFF_PASSWORD", "select");
  const ch = await import("../../lib/server/clickhouse");
  expect(ch.clickhouse).toMatchObject({ username: "runtime", password: "reader" });
  const maintenance = { username: "maintenance", password: "ddl", database: "test" };
  expect(ch.maintenanceClickhouse).toMatchObject(maintenance);
  expect(ch.createMaintenanceClient(5000)).toMatchObject({ ...maintenance, request_timeout: 5000 });
  expect(ch.cutoffCredentials()).toEqual({ username: "source", password: "select" });
});

it("rejects a partial maintenance pair", async () => {
  vi.stubEnv("CLICKHOUSE_MAINTENANCE_USERNAME", "maintenance");
  await expect(import("../../lib/server/clickhouse")).rejects.toThrow("CLICKHOUSE_MAINTENANCE_PASSWORD");
});

it("rejects a partial source pair without borrowing credentials", async () => {
  vi.stubEnv("CLICKHOUSE_CUTOFF_PASSWORD", "select");
  const ch = await import("../../lib/server/clickhouse");
  expect(ch.cutoffCredentials).toThrow("CLICKHOUSE_CUTOFF_USERNAME");
});
