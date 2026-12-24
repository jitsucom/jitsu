import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import schemaRoute from "../../pages/api/[workspaceId]/sql/schema";

// JITSU-321: the SQL schema of a ClickHouse destination whose host the local-address guard refuses (FETCH_FORBID_LOCAL) is a
// refusal of what the workspace configured, with its reason. It was a plain error, which a production server answers with a
// reference only, so the SQL viewer showed "Internal server error" and nothing about the host to fix. It is a 400 with the
// message. This goes through the real route, as an editor with an API key, against real Postgres.

// `fake.blockedOnQuery` swaps the client for one whose query is refused while the name is resolved (the guard's own error).
// A real name would need a DNS answer that is a non-public address and a connection attempt, so the refusal is injected; the
// literal address is the real thing.
const fake = vi.hoisted(() => ({ blockedOnQuery: false }));
vi.mock("../../pages/api/[workspaceId]/sql/query", async importOriginal => {
  const original = await importOriginal<typeof import("../../pages/api/[workspaceId]/sql/query")>();
  return {
    ...original,
    getClickhouseClient: (...args: Parameters<typeof original.getClickhouseClient>) =>
      fake.blockedOnQuery
        ? ({
            query: async () => {
              // what the guard raises (isBlockedAddressError reads `code`)
              throw Object.assign(new Error("blocked address"), { code: "EBLOCKED" });
            },
            close: async () => {},
          } as any)
        : original.getClickhouseClient(...args),
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  fake.blockedOnQuery = false;
});

function response() {
  const res: any = { statusCode: 200, body: undefined as any, headers: {} as Record<string, any> };
  res.status = (code: number) => ((res.statusCode = code), res);
  res.json = (body: any) => ((res.body = body), res);
  res.send = (body: any) => ((res.body = body), res);
  res.setHeader = (name: string, value: any) => ((res.headers[name] = value), res);
  res.getHeader = (name: string) => res.headers[name];
  res.end = () => res;
  return res;
}

async function schemaOf(host: string, env: { NODE_ENV: string; FETCH_FORBID_LOCAL?: string }) {
  const { user, workspace } = await seedWorkspace({ role: "editor" });
  const secret = randomId(24);
  const token = await deps().prisma.userApiToken.create({
    data: { hint: "x***", hash: createHash(secret), userId: user.internalId },
  });
  const destination = await deps().prisma.configurationObject.create({
    data: {
      workspaceId: workspace.id,
      type: "destination",
      config: {
        name: "ch",
        destinationType: "clickhouse",
        protocol: "http",
        hosts: [host],
        username: "default",
        password: "x",
        database: "default",
      },
    },
  });
  // The guard also reads two allowlists from the environment of the machine that runs the test: a host in either one is
  // let through and the route would query it, so both start empty here, whatever the shell sets.
  vi.stubEnv("FETCH_LOCAL_WHITELIST", "");
  vi.stubEnv("WAREHOUSE_LOCAL_WHITELIST", "");
  for (const [name, value] of Object.entries(env)) {
    vi.stubEnv(name, value);
  }
  const res = response();
  await schemaRoute(
    {
      method: "GET",
      headers: { authorization: `Bearer ${token.id}:${secret}` },
      query: { workspaceId: workspace.id, destinationId: destination.id },
      cookies: {},
      socket: { remoteAddress: "127.0.0.1" },
      url: `/api/${workspace.id}/sql/schema?destinationId=${destination.id}`,
    } as any,
    res
  );
  return res;
}

describe("GET /api/<workspace>/sql/schema with a host that the local-address guard refuses", () => {
  it("answers a 400 with the reason in production, for an address", async () => {
    const res = await schemaOf("127.0.0.1:8123", { NODE_ENV: "production", FETCH_FORBID_LOCAL: "true" });
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toBe("ClickHouse host 127.0.0.1 is not a public address");
    expect(res.body.error).not.toBe("internal_error");
    expect(res.body.stack).toBeUndefined();
  });

  it("answers a 400 with the reason in production, for a name that the guard refuses while it is resolved", async () => {
    fake.blockedOnQuery = true;
    const res = await schemaOf("warehouse.example:8123", { NODE_ENV: "production" });
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toBe("ClickHouse host is not a public address");
    expect(res.body.error).not.toBe("internal_error");
  });
});
