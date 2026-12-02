import { expect, it, vi } from "vitest";
import { createClient } from "@clickhouse/client";
import { getClickhouseClient } from "../../pages/api/[workspaceId]/sql/query";
import type { ClickhouseCredentials } from "../../lib/schema/destinations";

vi.mock("@clickhouse/client", () => ({
  createClient: vi.fn(),
}));

vi.mock("../../lib/api", () => {
  const route = {
    POST: () => route,
    GET: () => route,
    handler: () => route,
    toNextApiHandler: () => vi.fn(),
  };

  return {
    createRoute: () => route,
    verifyAccess: vi.fn(),
  };
});

vi.mock("../../lib/server/db", () => ({
  db: {},
}));

it.each([
  ["http", "localhost", "http://localhost:8123/"],
  ["http", "localhost:9001", "http://localhost:9001/"],
  ["https", "localhost", "https://localhost:8443/"],
  ["https", "localhost:9443", "https://localhost:9443/"],
  ["clickhouse", "localhost", "https://localhost:8443/"],
  ["clickhouse-secure", "localhost", "https://localhost:8443/"],
] as const)("uses the correct query URL for %s with host %s", (protocol, host, expectedUrl) => {
  const credentials: ClickhouseCredentials = {
    protocol,
    hosts: [host],
    username: "test",
    password: "test-password",
    database: "default",
    loadAsJson: false,
  };

  vi.mocked(createClient).mockClear();

  getClickhouseClient("test-workspace", credentials);

  expect(createClient).toHaveBeenCalledWith({
    url: expectedUrl,
    database: credentials.database,
    username: credentials.username,
    password: credentials.password,
  });
});
