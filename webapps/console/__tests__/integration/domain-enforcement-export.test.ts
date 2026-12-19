import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { getExport } from "../../pages/api/admin/export/[name]";

// JITSU-304 phase 2: under DOMAIN_VERIFICATION=enforce the export that ingest reads carries only the names a workspace has proven (verified) or
// that were grandfathered. Real database. Every assertion looks only at the names of its own test.
afterEach(() => vi.unstubAllEnvs());

const name = (label = "t") => `${label}-${randomId(8).toLowerCase()}.example.com`;
const prisma = () => deps().prisma;

function enforce() {
  vi.stubEnv("DOMAIN_VERIFICATION", "enforce");
  vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "export-key");
}

async function exported(streamId: string) {
  const chunks: string[] = [];
  await getExport("streams-with-destinations").data({ write: s => void chunks.push(s) });
  const rows: any[] = JSON.parse(chunks.join(""));
  return rows.find(r => r.id === streamId)?.stream?.domains as string[] | undefined;
}
const claim = (workspaceId: string, domain: string, status: string) =>
  prisma().domainClaim.create({
    data: { workspaceId, domain, status, verifiedAt: status === "pending" ? null : new Date() },
  });

/** A workspace with a stream that lists the given names, and domain objects for the others. */
async function workspaceWith(streamDomains: string[], domainObjects: string[] = []) {
  const { workspace } = await seedWorkspace();
  const stream = await prisma().configurationObject.create({
    data: { workspaceId: workspace.id, type: "stream", config: { name: "site", domains: streamDomains } },
  });
  for (const d of domainObjects) {
    await prisma().configurationObject.create({
      data: { workspaceId: workspace.id, type: "domain", config: { name: d } },
    });
  }
  return { workspace, stream };
}

describe("streams-with-destinations under DOMAIN_VERIFICATION=enforce", () => {
  // Ingest indexes and looks up hosts by the exact string, and a request's host is lower case. An older console stored a name in the spelling it was typed in,
  // so under enforce the export keeps the stored spelling (an exact match that works today keeps working) and adds the canonical spelling as an alias.
  it("exports a served legacy spelling as it was stored and adds the canonical spelling next to it", async () => {
    enforce();
    const [s, o] = [name("legacy-s"), name("legacy-o")];
    const stored = [s.replace("legacy", "LEGACY") + ".", o.replace("legacy", "LEGACY")];
    const { workspace, stream } = await workspaceWith([stored[0]], [stored[1]]);
    await claim(workspace.id, s, "verified");
    await claim(workspace.id, o, "verified");
    const out = await exported(stream.id);
    expect([...out!].sort()).toEqual([...stored, s, o].sort());
  });

  // Two streams of one workspace that spell the same name differently are admitted by the same claim. Each keeps its own exact match, and the alias is not
  // added where another stream already lists that canonical name, or lower case traffic would start to land in the legacy stream.
  it("does not alias a legacy spelling onto the canonical name that another stream of the workspace already lists", async () => {
    enforce();
    const n = name("two");
    const legacy = n.replace("two", "TWO");
    const { workspace, stream: legacyStream } = await workspaceWith([legacy]);
    const canonicalStream = await prisma().configurationObject.create({
      data: { workspaceId: workspace.id, type: "stream", config: { name: "other", domains: [n] } },
    });
    await claim(workspace.id, n, "verified");
    expect(await exported(legacyStream.id)).toEqual([legacy]);
    expect(await exported(canonicalStream.id)).toEqual([n]);
  });

  // The aliases are decided from the streams as they were read, and the same snapshot is what is exported. A stream that another request edits or soft-deletes
  // between the two reads must not take the exact entry of a name with it while its alias stays suppressed: lowercase requests would have no route at all.
  it.each([
    ["edited", (id: string) => ({ where: { id }, data: { config: { name: "other", domains: [] } } })],
    ["soft-deleted", (id: string) => ({ where: { id }, data: { deleted: true } })],
  ])(
    "exports a consistent set of names when the other stream is %s between the reads of the streams",
    async (_label, change) => {
      enforce();
      const n = name("snap");
      const legacy = n.replace("snap", "SNAP");
      const { workspace, stream: legacyStream } = await workspaceWith([legacy]);
      const other = await prisma().configurationObject.create({
        data: { workspaceId: workspace.id, type: "stream", config: { name: "other", domains: [n] } },
      });
      await claim(workspace.id, n, "verified");
      // the first query after the streams were read for the aliases (the classic mappings) is the point where the other stream changes
      const original = prisma().configurationObject.findMany.bind(prisma().configurationObject);
      let changed = false;
      const spy = vi.spyOn(prisma().configurationObject, "findMany").mockImplementation(((args: any) => {
        const result = original(args);
        if (!changed && args?.where?.type === "misc") {
          changed = true;
          return result.then(async rows => {
            await prisma().configurationObject.update(change(other.id) as any);
            return rows;
          });
        }
        return result;
      }) as any);
      const chunks: string[] = [];
      await getExport("streams-with-destinations").data({ write: s => void chunks.push(s) });
      spy.mockRestore();
      expect(changed).toBe(true);
      const rows: any[] = JSON.parse(chunks.join(""));
      const names = rows
        .filter(r => [legacyStream.id, other.id].includes(r.id))
        .flatMap(r => r.stream.domains as string[]);
      // the canonical name is either exported exactly or the legacy spelling carries it as an alias: never neither
      expect(names).toContain(n);
      expect(names).toContain(legacy);
    }
  );

  // The export holds a transaction for its snapshot. Anything else it reads while the transaction is open needs a SECOND connection, and with a pool of one
  // (connection_limit=1) or a pool that concurrent exports have used up, the export would wait for itself and fail: ingest could not refresh its routing.
  it("exports with a pool of ONE connection: nothing else is read while the snapshot is open", async () => {
    enforce();
    const n = name("pool");
    const { workspace, stream } = await workspaceWith([n]);
    await claim(workspace.id, n, "verified");
    const { PrismaClient } = await import("@prisma/client");
    const { getApplicationDatabaseUrl, db } = await import("../../lib/server/db");
    const limited = new PrismaClient({
      datasources: { db: { url: `${getApplicationDatabaseUrl()}&connection_limit=1&pool_timeout=3` } },
    });
    const spy = vi.spyOn(db, "prisma").mockReturnValue(limited as any);
    try {
      expect(await exported(stream.id)).toEqual([n]);
    } finally {
      spy.mockRestore();
      await limited.$disconnect();
    }
  });

  it("carries the verified and the grandfathered names, from the stream and from domain objects, and withholds the rest", async () => {
    enforce();
    const [verified, grandfathered, pending, noRow, objVerified, objPending] = ["v", "g", "p", "n", "ov", "op"].map(l =>
      name(l)
    );
    const { workspace, stream } = await workspaceWith(
      [verified, grandfathered, pending, noRow],
      [objVerified, objPending]
    );
    await claim(workspace.id, verified, "verified");
    await claim(workspace.id, grandfathered, "grandfathered");
    await claim(workspace.id, pending, "pending");
    await claim(workspace.id, objVerified, "verified");
    await claim(workspace.id, objPending, "pending");
    const domains = (await exported(stream.id))!;
    expect([...domains].sort()).toEqual([grandfathered, objVerified, verified].sort());
  });

  it("does not serve a name to a workspace because ANOTHER workspace holds it", async () => {
    enforce();
    const n = name("shared");
    const owner = await workspaceWith([n]);
    const other = await workspaceWith([n]);
    await claim(owner.workspace.id, n, "verified");
    await claim(other.workspace.id, n, "pending");
    expect(await exported(owner.stream.id)).toEqual([n]);
    expect(await exported(other.stream.id)).toEqual([]);
  });

  it("compares names as they are stored: case and a trailing dot do not hide a claim", async () => {
    enforce();
    const n = name("case");
    const { workspace, stream } = await workspaceWith([n.toUpperCase()]);
    await claim(workspace.id, n, "verified");
    // served as stored, and under its canonical spelling too
    expect([...(await exported(stream.id))!].sort()).toEqual([n, n.toUpperCase()].sort());
  });

  it("serves everything it did before while the mode is observe or off, claims or not", async () => {
    const [a, b] = [name("a"), name("b")];
    const { workspace, stream } = await workspaceWith([a], [b]);
    await claim(workspace.id, a, "pending");
    expect([...(await exported(stream.id))!].sort()).toEqual([a, b].sort()); // off
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "export-key");
    expect([...(await exported(stream.id))!].sort()).toEqual([a, b].sort());
  });

  it("does not read the claim table at all while the mode is not enforce", async () => {
    const { stream } = await workspaceWith([name()]);
    const spy = vi.spyOn(prisma().domainClaim, "findMany");
    await exported(stream.id);
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    await exported(stream.id);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("changes the last-modified time of the export when a claim changes, so that ingest fetches it again", async () => {
    enforce();
    const n = name("lm");
    const { workspace } = await workspaceWith([n]);
    const exp = getExport("streams-with-destinations");
    const before = (await exp.lastModified())!;
    await new Promise(r => setTimeout(r, 20));
    await claim(workspace.id, n, "verified");
    const after = (await exp.lastModified())!;
    expect(after.getTime()).toBeGreaterThan(before.getTime());
  });

  it("does not look at the claim table for the last-modified time while the mode is not enforce", async () => {
    const { workspace } = await workspaceWith([name()]);
    const exp = getExport("streams-with-destinations");
    const base = (await exp.lastModified())!;
    await new Promise(r => setTimeout(r, 20));
    await claim(workspace.id, name("late"), "verified");
    expect((await exp.lastModified())!.getTime()).toBe(base.getTime());
  });
});
