import { waitUntilBlocked } from "./support/lock-wait";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { startDnsServer } from "./support/dns-server";
import { ConfigObjectsService } from "../../lib/server/config-objects-service";
import { provisionTakenOver } from "../../lib/server/config-objects-service";
import { allowVerifyAttempt, challengeValue } from "../../lib/server/domain-verification";
import domainVerifyRoute from "../../pages/api/[workspaceId]/domain-verify";

// JITSU-304 phase 2: a name held (verified) by another workspace is taken over WHEN THE STREAM IS SAVED, if the new workspace proves it in DNS and the
// holder's proof is gone. Nothing happens before the save, so cancelling the form changes nothing, and the API and the CLI get the same behaviour.
// A holder that still proves its name, a grandfathered holder, and a workspace that does not prove the name all keep the save refused.
const ingress = vi.hoisted(() => ({
  calls: [] as string[],
  hang: new Set<string>(),
  signals: new Map<string, AbortSignal | undefined>(),
  onCall: undefined as undefined | ((domain: string) => Promise<void>),
}));
vi.mock("../../lib/server/custom-domains", async importOriginal => ({
  ...(await importOriginal<typeof import("../../lib/server/custom-domains")>()),
  customDomainCnames: ["cname.jitsu.test"],
  checkOrAddToIngress: async (domain: string, signal?: AbortSignal) => {
    ingress.calls.push(domain);
    ingress.signals.set(domain, signal);
    await ingress.onCall?.(domain);
    if (ingress.hang.has(domain)) await new Promise(() => {}); // a certificate operation that never answers
    return { status: "ok" };
  },
}));

const KEY = "save-takeover-key";
let dns: Awaited<ReturnType<typeof startDnsServer>>;
beforeAll(async () => {
  dns = await startDnsServer();
});
afterAll(async () => dns.close());
beforeEach(() => {
  ingress.calls.length = 0;
  ingress.hang.clear();
  ingress.signals.clear();
  ingress.onCall = undefined;
  dns.records.clear();
});
afterEach(() => vi.unstubAllEnvs());

const id = () => randomId(8).toLowerCase();
const prisma = () => deps().prisma;
const svc = () => new ConfigObjectsService({ prisma: deps().prisma });
function enforce() {
  vi.stubEnv("DOMAIN_VERIFICATION", "enforce");
  vi.stubEnv("DOMAIN_VERIFICATION_KEYS", KEY);
  vi.stubEnv("DOMAIN_VERIFICATION_DNS_SERVERS", dns.address);
}
async function oneOwnerIndex() {
  await prisma().$executeRawUnsafe(readFileSync(path.join(__dirname, "../../prisma/domain-claim.sql"), "utf8"));
}
const host = (n: string) => `_jitsu-challenge.${n}`;
const rowOf = (workspaceId: string, domain: string) =>
  prisma().domainClaim.findUnique({ where: { workspaceId_domain: { workspaceId, domain } } });
const save = (w: Awaited<ReturnType<typeof seedWorkspace>>, domain: string) =>
  svc().create(w.user, w.workspace.id, "stream", { name: `site-${id()}`, domains: [domain] }, { generateId: true });
const save2 = (w: Awaited<ReturnType<typeof seedWorkspace>>, domains: string[]) =>
  svc().create(w.user, w.workspace.id, "stream", { name: `site-${id()}`, domains }, { generateId: true });
const streamsOf = (workspaceId: string) =>
  prisma().configurationObject.count({ where: { workspaceId, type: "stream", deleted: false } });

async function holderOf(n: string, status: "verified" | "grandfathered" = "verified") {
  const a = await seedWorkspace();
  await prisma().domainClaim.create({
    data:
      status === "verified"
        ? {
            workspaceId: a.workspace.id,
            domain: n,
            status,
            verifiedAt: new Date(),
            verifiedVia: n,
            verifiedValue: challengeValue(KEY, a.workspace.id, n),
          }
        : { workspaceId: a.workspace.id, domain: n, status, verifiedAt: new Date() },
  });
  return a;
}

describe("saving a stream with a name that another workspace has verified (enforce)", () => {
  it("takes the name over and saves, when the new workspace proves it and the holder's proof is gone", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `lapsed-${id()}.example.com`;
    const a = await holderOf(n);
    const b = await seedWorkspace();
    dns.records.set(host(n), [[challengeValue(KEY, b.workspace.id, n)]]);
    await expect(save(b, n)).resolves.toBeTruthy();
    expect(await streamsOf(b.workspace.id)).toBe(1);
    expect(await rowOf(b.workspace.id, n)).toMatchObject({ status: "verified" });
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "pending", verifiedValue: null });
    // after the save has committed the name is provisioned (certificate), so a REST or CLI takeover does not wait for someone to call domain-check
    expect(ingress.calls).toContain(n);
  });

  it("keeps the save refused, and the holder's claim, when the holder still proves the name", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `still-${id()}.example.com`;
    const a = await holderOf(n);
    const b = await seedWorkspace();
    dns.records.set(host(n), [[challengeValue(KEY, a.workspace.id, n)], [challengeValue(KEY, b.workspace.id, n)]]);
    await expect(save(b, n)).rejects.toThrow(/already in use/);
    expect(await streamsOf(b.workspace.id)).toBe(0);
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "verified" });
  });

  it("keeps the save refused when the new workspace does not prove the name", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `noproof-${id()}.example.com`;
    const a = await holderOf(n);
    const b = await seedWorkspace();
    await expect(save(b, n)).rejects.toThrow(/already in use/);
    expect(await streamsOf(b.workspace.id)).toBe(0);
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "verified" });
  });

  it("does not even look in DNS for a grandfathered holder: it has no proof to lapse", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `grand-${id()}.example.com`;
    const a = await holderOf(n, "grandfathered");
    const b = await seedWorkspace();
    dns.records.set(host(n), [[challengeValue(KEY, b.workspace.id, n)]]);
    const before = dns.queries.length;
    await expect(save(b, n)).rejects.toThrow(/already in use/);
    expect(dns.queries.length).toBe(before);
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "grandfathered" });
  });

  it("does not try a takeover while the mode is observe: the save is refused without a DNS lookup", async () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", KEY);
    vi.stubEnv("DOMAIN_VERIFICATION_DNS_SERVERS", dns.address);
    await oneOwnerIndex();
    const n = `observe-${id()}.example.com`;
    const a = await holderOf(n);
    await prisma().configurationObject.create({
      data: { workspaceId: a.workspace.id, type: "stream", config: { name: "site", domains: [n] } },
    });
    const b = await seedWorkspace();
    dns.records.set(host(n), [[challengeValue(KEY, b.workspace.id, n)]]);
    const before = dns.queries.length;
    await expect(save(b, n)).rejects.toThrow(/already in use/);
    expect(dns.queries.length).toBe(before);
  });

  it("limits the attempts like the verify route: the 21st takeover attempt of a workspace in a minute is refused without a lookup", async () => {
    enforce();
    await oneOwnerIndex();
    const b = await seedWorkspace();
    const messages: string[] = [];
    for (let i = 0; i < 22; i++) {
      const n = `many-${i}-${id()}.example.com`;
      await holderOf(n);
      await save(b, n).catch(e => messages.push(String(e.message)));
    }
    expect(messages).toHaveLength(22);
    expect(messages.slice(0, 20).every(m => /already in use/.test(m))).toBe(true);
    expect(messages[21]).toMatch(/Too many/);
  });
});

// The takeover is applied in the SAME transaction as the write. Checking DNS is outside it, but a failure anywhere in the save undoes the takeover too.
describe("a save that fails does not leave a takeover behind (enforce)", () => {
  it("rolls the first name's takeover back when a second name of the same save is refused", async () => {
    enforce();
    await oneOwnerIndex();
    const [n1, n2] = [`first-${id()}.example.com`, `second-${id()}.example.com`];
    const a = await holderOf(n1); // lapsed: no proof in DNS
    const c = await holderOf(n2); // still proves its name
    const b = await seedWorkspace();
    dns.records.set(host(n1), [[challengeValue(KEY, b.workspace.id, n1)]]);
    dns.records.set(host(n2), [[challengeValue(KEY, c.workspace.id, n2)], [challengeValue(KEY, b.workspace.id, n2)]]);
    await expect(
      svc().create(b.user, b.workspace.id, "stream", { name: `site-${id()}`, domains: [n1, n2] }, { generateId: true })
    ).rejects.toThrow(/already in use/);
    expect(await streamsOf(b.workspace.id)).toBe(0);
    expect(await rowOf(a.workspace.id, n1)).toMatchObject({ status: "verified" }); // the holder of the first name is where it was
    expect(await rowOf(b.workspace.id, n1)).not.toMatchObject({ status: "verified" });
    expect(await rowOf(c.workspace.id, n2)).toMatchObject({ status: "verified" });
  });
});

describe("the takeover attempt of a save counts against the address (enforce)", () => {
  it("refuses a save from an address that has used up its verification checks, though the workspace itself has not", async () => {
    enforce();
    await oneOwnerIndex();
    const ip = `192.0.2.${Math.floor(Math.random() * 200) + 1}`;
    for (let i = 0; i < 60; i++) {
      expect(allowVerifyAttempt(`someone-${i}-${id()}`, Date.now(), ip)).toBe(true);
    }
    const n = `address-${id()}.example.com`;
    await holderOf(n);
    const b = await seedWorkspace();
    const req: any = { headers: {}, socket: { remoteAddress: ip } };
    await expect(
      svc().create(b.user, b.workspace.id, "stream", { name: `site-${id()}`, domains: [n] }, { generateId: true, req })
    ).rejects.toThrow(/Too many/);
    // the same save from another address is only refused because the name is held
    const other: any = { headers: {}, socket: { remoteAddress: "198.51.100.200" } };
    await expect(
      svc().create(
        b.user,
        b.workspace.id,
        "stream",
        { name: `site-${id()}`, domains: [n] },
        { generateId: true, req: other }
      )
    ).rejects.toThrow(/already in use/);
  });
});

// The Verify button of a row cannot tell a saved name from one that is only in an open form. The server can: the verify route takes a name over only
// when this workspace has already saved it, so a form that is cancelled never costs the old holder its route.
describe("POST domain-verify under enforce", () => {
  async function verify(w: Awaited<ReturnType<typeof seedWorkspace>>, domain: string) {
    const { createHash } = await import("juava");
    const secret = randomId(24);
    const token = await prisma().userApiToken.create({
      data: { hint: "x***", hash: createHash(secret), userId: w.user.internalId },
    });
    const out = { status: 200, body: undefined as any };
    const res: any = {
      status(code: number) {
        out.status = code;
        return this;
      },
      json(b: any) {
        out.body = b;
        return this;
      },
      send(b: any) {
        out.body = b;
        return this;
      },
      setHeader() {},
      getHeader() {},
      end() {},
    };
    await domainVerifyRoute(
      {
        method: "POST",
        headers: { host: "localhost", authorization: `Bearer ${token.id}:${secret}` },
        query: { workspaceId: w.workspace.id },
        body: { domain },
        cookies: {},
        url: "/",
        socket: { remoteAddress: `10.20.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` },
      } as any,
      res
    );
    return out;
  }

  it("does not take a name over for a name that is not saved in this workspace", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `unsaved-${id()}.example.com`;
    const a = await holderOf(n);
    const b = await seedWorkspace();
    dns.records.set(host(n), [[challengeValue(KEY, b.workspace.id, n)]]);
    const r = await verify(b, n);
    expect(r.body).toMatchObject({ outcome: "held_by_other_workspace" });
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "verified" });
  });

  it("recognises a saved name that an older console stored in the spelling it was typed in", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `legacy-${id()}.example.com`;
    const a = await holderOf(n);
    const b = await seedWorkspace();
    await prisma().configurationObject.create({
      data: {
        workspaceId: b.workspace.id,
        type: "stream",
        config: { name: "site", domains: [n.replace("legacy", "LEGACY")] },
      },
    });
    dns.records.set(host(n), [[challengeValue(KEY, b.workspace.id, n)]]);
    const r = await verify(b, n);
    expect(r.body).toMatchObject({ outcome: "verified" });
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "pending" });
  });

  it("takes the name over for a name this workspace has saved", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `saved-${id()}.example.com`;
    const a = await holderOf(n);
    const b = await seedWorkspace();
    await prisma().configurationObject.create({
      data: { workspaceId: b.workspace.id, type: "stream", config: { name: "site", domains: [n] } },
    });
    dns.records.set(host(n), [[challengeValue(KEY, b.workspace.id, n)]]);
    const r = await verify(b, n);
    expect(r.body).toMatchObject({ outcome: "verified" });
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "pending" });
    expect(await rowOf(b.workspace.id, n)).toMatchObject({ status: "verified" });
  });

  // The save of a new name skips the ingress while its claim is pending, so a client of the API that saves and then verifies has nothing else that provisions
  // it: the editor follows Verify with domain-check, a script does not (review of 15 Dec 2026).
  it("provisions the ingress entry of a saved name once the verification has succeeded", async () => {
    enforce();
    const n = `provision-${id()}.example.com`;
    const b = await seedWorkspace();
    await save(b, n);
    expect(ingress.calls, "the save itself provisions nothing for a name that is not proven").toEqual([]);
    dns.records.set(host(n), [[challengeValue(KEY, b.workspace.id, n)]]);
    const r = await verify(b, n);
    expect(r.body).toMatchObject({ outcome: "verified" });
    expect(ingress.calls).toEqual([n]);
  });

  // `saved` is read before the DNS lookup. An editor can remove the last reference to the name during it, and the entry would then be made for a name that no
  // longer exists (review of 15 Dec 2026).
  it("provisions nothing when the name was removed from the configuration while it was being verified", async () => {
    enforce();
    const n = `removed-${id()}.example.com`;
    const b = await seedWorkspace();
    await save(b, n);
    dns.records.set(host(n), [[challengeValue(KEY, b.workspace.id, n)]]);
    // after the proof is found and before the claim is recorded, the stream is deleted
    const original = prisma().domainClaim.findFirst.bind(prisma().domainClaim);
    const spy = vi.spyOn(prisma().domainClaim, "findFirst").mockImplementationOnce(((args: any) =>
      prisma()
        .configurationObject.updateMany({
          where: { workspaceId: b.workspace.id, type: "stream" },
          data: { deleted: true },
        })
        .then(() => original(args))) as any);
    const r = await verify(b, n);
    spy.mockRestore();
    expect(r.body).toMatchObject({ outcome: "verified" });
    expect(ingress.calls).toEqual([]);
  });

  it("provisions nothing for a name that is only in an open form, or whose proof is not found", async () => {
    enforce();
    const open = `openform-${id()}.example.com`;
    const b = await seedWorkspace();
    dns.records.set(host(open), [[challengeValue(KEY, b.workspace.id, open)]]);
    expect((await verify(b, open)).body).toMatchObject({ outcome: "verified" });
    const missing = `missing-${id()}.example.com`;
    await save(b, missing);
    expect((await verify(b, missing)).body).toMatchObject({ outcome: "not_found" });
    expect(ingress.calls).toEqual([]);
  });

  it("answers the verification even when the ingress manager never answers", async () => {
    enforce();
    const n = `hang-${id()}.example.com`;
    const b = await seedWorkspace();
    await save(b, n);
    ingress.hang.add(n);
    dns.records.set(host(n), [[challengeValue(KEY, b.workspace.id, n)]]);
    const started = Date.now();
    const r = await verify(b, n);
    expect(r.body).toMatchObject({ outcome: "verified" });
    expect(Date.now() - started, "bounded by the provisioning deadline").toBeLessThan(15_000);
    expect(await rowOf(b.workspace.id, n)).toMatchObject({ status: "verified" });
  });
});

describe("a save that takes names over (enforce)", () => {
  it("provisions the names it took over after the commit, and not the ones it refused", async () => {
    enforce();
    await oneOwnerIndex();
    const [n1, n2] = [`prov-${id()}.example.com`, `prov2-${id()}.example.com`];
    await holderOf(n1);
    await holderOf(n2);
    const b = await seedWorkspace();
    dns.records.set(host(n1), [[challengeValue(KEY, b.workspace.id, n1)]]);
    // n2 is not proven: the whole save is refused and nothing is provisioned
    await expect(save2(b, [n1, n2])).rejects.toThrow(/already in use/);
    expect(ingress.calls).toEqual([]);
    await expect(save2(b, [n1])).resolves.toBeTruthy();
    expect(ingress.calls).toEqual([n1]);
  });

  it("saves a stream that lists the same name twice, taking it over once", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `twice-${id()}.example.com`;
    const a = await holderOf(n);
    const b = await seedWorkspace();
    dns.records.set(host(n), [[challengeValue(KEY, b.workspace.id, n)]]);
    await expect(save2(b, [n, n, n.toUpperCase()])).resolves.toBeTruthy();
    expect(await rowOf(b.workspace.id, n)).toMatchObject({ status: "verified" });
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "pending" });
  });

  it("refuses at the first name that cannot be taken over: 21 held names cost one check, not the whole allowance", async () => {
    enforce();
    await oneOwnerIndex();
    const b = await seedWorkspace();
    const held: string[] = [];
    for (let i = 0; i < 21; i++) {
      const n = `held-${i}-${id()}.example.com`;
      const holder = await holderOf(n);
      dns.records.set(host(n), [[challengeValue(KEY, holder.workspace.id, n)]]); // the holder still proves it
      held.push(n);
    }
    await expect(save2(b, held)).rejects.toThrow(/already in use/); // not "Too many"
    // one check was used, so 19 are left of the 20 a minute
    const left = Array.from({ length: 22 }, () => allowVerifyAttempt(b.workspace.id)).filter(Boolean).length;
    expect(left).toBe(19);
  });
});

describe("provisioning after a takeover commits", () => {
  it("aborts a call that never answers at the deadline and goes on to the next name, one request at a time", async () => {
    const w = await seedWorkspace();
    const [slow, fast] = [`slow-${id()}.example.com`, `fast-${id()}.example.com`];
    for (const n of [slow, fast]) {
      await prisma().domainClaim.create({
        data: { workspaceId: w.workspace.id, domain: n, status: "verified", verifiedAt: new Date() },
      });
    }
    ingress.hang.add(slow);
    let slowWasAbortedBeforeNext = false;
    ingress.onCall = async d => {
      if (d === fast) slowWasAbortedBeforeNext = ingress.signals.get(slow)?.aborted === true;
    };
    const started = Date.now();
    await provisionTakenOver(prisma(), w.workspace.id, [slow, fast], 100, 5000);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(ingress.signals.get(slow)?.aborted).toBe(true); // the request is cancelled, not only no longer waited for
    expect(slowWasAbortedBeforeNext).toBe(true); // never two requests at once
    expect(ingress.calls).toEqual([slow, fast]); // a name after a timeout is still provisioned
    expect(ingress.signals.get(fast)?.aborted).toBe(false);
  });

  it("stops starting requests once the total time of the provisioning is used up, so a save cannot wait N times the deadline", async () => {
    const w = await seedWorkspace();
    const names = [1, 2, 3, 4].map(i => `cap${i}-${id()}.example.com`);
    for (const n of names) {
      await prisma().domainClaim.create({
        data: { workspaceId: w.workspace.id, domain: n, status: "verified", verifiedAt: new Date() },
      });
      ingress.hang.add(n);
    }
    const started = Date.now();
    await provisionTakenOver(prisma(), w.workspace.id, names, 100, 250);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(ingress.calls.length).toBeLessThan(4);
    expect(ingress.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("counts the time of the claim lookup in the budget: no request is started once the lookup has used it up", async () => {
    enforce();
    const w = await seedWorkspace();
    const n = `late-${id()}.example.com`;
    await prisma().domainClaim.create({
      data: { workspaceId: w.workspace.id, domain: n, status: "verified", verifiedAt: new Date() },
    });
    const original = prisma().domainClaim.findUnique.bind(prisma().domainClaim);
    const spy = vi
      .spyOn(prisma().domainClaim, "findUnique")
      .mockImplementation(((args: any) => new Promise(r => setTimeout(r, 300)).then(() => original(args))) as any);
    const started = Date.now();
    await provisionTakenOver(prisma(), w.workspace.id, [n], 10_000, 200);
    spy.mockRestore();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(ingress.calls).toEqual([]);
  });

  // Deleting a stream leaves the claims of its names as they are, so the claim alone does not say that a name is still configured (review of 15 Dec 2026).
  it("asks for the entry of a name only while this workspace still lists it", async () => {
    enforce();
    const w = await seedWorkspace();
    const [first, second] = [`list-one-${id()}.example.com`, `list-two-${id()}.example.com`];
    for (const n of [first, second]) {
      await prisma().domainClaim.create({
        data: { workspaceId: w.workspace.id, domain: n, status: "verified", verifiedAt: new Date() },
      });
    }
    const stream = await save2(w, [first, second]);
    ingress.calls.length = 0; // the save itself provisioned what it provisioned: this is about the helper
    // an editor deletes the only stream while the first name is being provisioned
    ingress.onCall = async d => {
      if (d === first) {
        await prisma().configurationObject.update({ where: { id: stream.id }, data: { deleted: true } });
      }
    };
    await provisionTakenOver(prisma(), w.workspace.id, [first, second]);
    expect(ingress.calls).toEqual([first]);
  });

  it("asks for the entry of a name only while this workspace still holds a served claim on it", async () => {
    enforce();
    const w = await seedWorkspace();
    const [first, second] = [`one-${id()}.example.com`, `two-${id()}.example.com`];
    for (const n of [first, second]) {
      await prisma().domainClaim.create({
        data: { workspaceId: w.workspace.id, domain: n, status: "verified", verifiedAt: new Date() },
      });
    }
    // the names are listed, as they are for every caller: the helper asks for an entry only for a name that is served and still listed
    await save2(w, [first, second]);
    ingress.calls.length = 0;
    // an admin removes the second claim while the first is being provisioned
    ingress.onCall = async d => {
      if (d === first) {
        await prisma().domainClaim.update({
          where: { workspaceId_domain: { workspaceId: w.workspace.id, domain: second } },
          data: { status: "pending", verifiedAt: null },
        });
      }
    };
    await provisionTakenOver(prisma(), w.workspace.id, [first, second]);
    expect(ingress.calls).toEqual([first]);
  });
});

describe("a save by a workspace that is being deleted at the same time (enforce)", () => {
  it("does not take the name from a live holder", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `deleting-${id()}.example.com`;
    const a = await holderOf(n);
    const b = await seedWorkspace();
    dns.records.set(host(n), [[challengeValue(KEY, b.workspace.id, n)]]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let deleted!: () => void;
    const deletedInTransaction = new Promise<void>(resolve => (deleted = resolve));
    // an uncommitted delete of the workspace on another connection
    const deleter = prisma().$transaction(async tx => {
      await tx.workspace.update({ where: { id: b.workspace.id }, data: { deleted: true } });
      deleted();
      await gate;
    });
    await deletedInTransaction;
    const saving = save(b, n).then(
      () => "saved",
      (e: Error) => e.message
    );
    const blocked = await waitUntilBlocked(prisma());
    release();
    await deleter;
    expect(blocked, "the save waited on the lock").toBe(true);
    expect(await saving).toMatch(/already in use/);
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "verified" });
  });
});

describe("a save whose holder disappears while it is being checked (enforce)", () => {
  it("goes on without a takeover when the claim that made the name unavailable is gone by the time of the plan", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `vanish-${id()}.example.com`;
    const a = await holderOf(n);
    const b = await seedWorkspace();
    // an admin removes the holder's claim between the availability check and the plan
    const original = prisma().domainClaim.findFirst.bind(prisma().domainClaim);
    const spy = vi.spyOn(prisma().domainClaim, "findFirst").mockImplementationOnce(((args: any) =>
      prisma()
        .domainClaim.deleteMany({ where: { workspaceId: a.workspace.id, domain: n } })
        .then(() => original(args))) as any);
    await expect(save2(b, [n])).resolves.toBeTruthy();
    spy.mockRestore();
    expect(await streamsOf(b.workspace.id)).toBe(1);
  });
});

// After a takeover the former holder's stream still lists the name: it is withheld from routing, not removed. An edit of that stream that does not touch the name
// (its name, a write key) must still save: the save used to claim every name of the merged stream again, and the current holder's proof refused it. Only a name
// the edit ATTACHES is claimed (review of 15 Dec 2026).
describe("editing a stream whose name was taken over by another workspace (enforce)", () => {
  async function takenOverStream() {
    enforce();
    await oneOwnerIndex();
    const n = `edited-${id()}.example.com`;
    const a = await holderOf(n);
    // through the service, as a user saves it: the update validates the merged stream, which needs what the service adds when it creates one
    const stream = await svc().create(
      a.user,
      a.workspace.id,
      "stream",
      { name: "original", domains: [n] },
      { generateId: true }
    );
    const b = await seedWorkspace();
    dns.records.set(host(n), [[challengeValue(KEY, b.workspace.id, n)]]);
    await save(b, n);
    expect(await rowOf(b.workspace.id, n), "the taker holds the name").toMatchObject({ status: "verified" });
    expect(await rowOf(a.workspace.id, n), "the former holder dropped to pending").toMatchObject({ status: "pending" });
    return { n, a, b, stream };
  }

  it("saves an edit that does not touch the name", async () => {
    const { a, stream, n } = await takenOverStream();
    await expect(
      svc().update(a.user, a.workspace.id, "stream", stream.id, { name: "renamed" })
    ).resolves.toBeUndefined();
    const stored = (await prisma().configurationObject.findUnique({ where: { id: stream.id } }))?.config as any;
    expect(stored.name).toBe("renamed");
    expect(stored.domains, "the name is still listed, and still withheld").toEqual([n]);
  });

  // The input filter of the stream checks every name of the merged stream before writeClaimingDomains can skip the unchanged ones. After an administrator's grant the
  // new holder's claim is grandfathered, which the filter refuses outright (review of 15 Dec 2026).
  it("saves an edit that does not touch the name after the new holder received an administrator's grant", async () => {
    const { a, b, stream, n } = await takenOverStream();
    await prisma().domainClaim.update({
      where: { workspaceId_domain: { workspaceId: b.workspace.id, domain: n } },
      data: { status: "grandfathered" },
    });
    await expect(
      svc().update(a.user, a.workspace.id, "stream", stream.id, { name: "renamed" })
    ).resolves.toBeUndefined();
    expect(((await prisma().configurationObject.findUnique({ where: { id: stream.id } }))?.config as any).name).toBe(
      "renamed"
    );
  });

  // the same rule for a workspace domain object: its name is what it claims
  it("saves a workspace domain whose name did not change after the new holder received an administrator's grant", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `wsd-${id()}.example.com`;
    const a = await holderOf(n);
    const object = await svc().create(a.user, a.workspace.id, "domain", { name: n }, { generateId: true });
    const b = await seedWorkspace();
    dns.records.set(host(n), [[challengeValue(KEY, b.workspace.id, n)]]);
    await save(b, n);
    await prisma().domainClaim.update({
      where: { workspaceId_domain: { workspaceId: b.workspace.id, domain: n } },
      data: { status: "grandfathered" },
    });
    await expect(svc().update(a.user, a.workspace.id, "domain", object.id, { name: n })).resolves.toBeUndefined();
    const other = `wsd-other-${id()}.example.com`;
    await holderOf(other, "grandfathered");
    await expect(svc().update(a.user, a.workspace.id, "domain", object.id, { name: other })).rejects.toThrow(
      /already in use/
    );
  });

  it("still refuses a name that the edit attaches when its holder is grandfathered", async () => {
    const { a, stream, n } = await takenOverStream();
    const other = `granted-${id()}.example.com`;
    const holder = await holderOf(other, "grandfathered");
    expect(holder.workspace.id).toBeTruthy();
    await expect(svc().update(a.user, a.workspace.id, "stream", stream.id, { domains: [n, other] })).rejects.toThrow(
      /already in use/
    );
    expect(
      ((await prisma().configurationObject.findUnique({ where: { id: stream.id } }))?.config as any).domains
    ).toEqual([n]);
  });

  it("still refuses a name that the edit attaches and another workspace holds", async () => {
    const { a, b, stream, n } = await takenOverStream();
    const other = `attached-${id()}.example.com`;
    await prisma().domainClaim.create({
      data: {
        workspaceId: b.workspace.id,
        domain: other,
        status: "verified",
        verifiedAt: new Date(),
        verifiedVia: other,
        verifiedValue: challengeValue(KEY, b.workspace.id, other),
      },
    });
    dns.records.set(host(other), [[challengeValue(KEY, b.workspace.id, other)]]);
    await expect(svc().update(a.user, a.workspace.id, "stream", stream.id, { domains: [n, other] })).rejects.toThrow(
      /already in use/
    );
    const stored = (await prisma().configurationObject.findUnique({ where: { id: stream.id } }))?.config as any;
    expect(stored.domains, "nothing was saved").toEqual([n]);
  });
});

// The save provisions a name only when its claim is served when the filter reads it. A verification that commits after that read and before the save does
// leaves nobody to provision the name: the verify route found the name not saved yet (the replacement stream was still uncommitted), and the save had already
// decided. The save reads the claims again after it has committed (review of 15 Dec 2026).
describe("a save and a verification that commit in the wrong order (enforce)", () => {
  it("provisions a name whose claim became served between the filter and the commit of the save", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `replace-${id()}.example.com`;
    const b = await seedWorkspace();
    await prisma().domainClaim.create({ data: { workspaceId: b.workspace.id, domain: n, status: "pending" } });
    // the verification commits just before the transaction of the save starts, after the filter has read the pending claim
    const original = prisma().$transaction.bind(prisma());
    const spy = vi.spyOn(prisma(), "$transaction").mockImplementationOnce(((...args: any[]) =>
      prisma()
        .domainClaim.update({
          where: { workspaceId_domain: { workspaceId: b.workspace.id, domain: n } },
          data: { status: "verified", verifiedAt: new Date(), verifiedVia: n, verifiedValue: "proof" },
        })
        .then(() => (original as any)(...args))) as any);
    await save(b, n);
    spy.mockRestore();
    expect(await rowOf(b.workspace.id, n)).toMatchObject({ status: "verified" });
    expect(ingress.calls).toEqual([n]);
  });

  // The service read the claim as pending, a verification committed, and the filter then read it as served and made the entry: the save must not make it again
  // after the commit. It is the filter that says what it sent to the ingress manager (review of 15 Dec 2026).
  it("makes the entry of a name once when the claim becomes served between the service's read and the filter's", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `once-${id()}.example.com`;
    const b = await seedWorkspace();
    await prisma().domainClaim.create({ data: { workspaceId: b.workspace.id, domain: n, status: "pending" } });
    const original = prisma().domainClaim.findUnique.bind(prisma().domainClaim);
    const spy = vi.spyOn(prisma().domainClaim, "findUnique").mockImplementationOnce(((args: any) =>
      original(args).then(async (row: any) => {
        await prisma().domainClaim.update({
          where: { workspaceId_domain: { workspaceId: b.workspace.id, domain: n } },
          data: { status: "verified", verifiedAt: new Date(), verifiedVia: n, verifiedValue: "proof" },
        });
        return row;
      })) as any);
    await save(b, n);
    spy.mockRestore();
    expect(await rowOf(b.workspace.id, n)).toMatchObject({ status: "verified" });
    expect(ingress.calls).toEqual([n]);
  });

  it("makes no entry for a name whose claim is still pending after the save (control)", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `still-pending-${id()}.example.com`;
    const b = await seedWorkspace();
    await save(b, n);
    expect(await rowOf(b.workspace.id, n)).toMatchObject({ status: "pending" });
    expect(ingress.calls).toEqual([]);
  });
});
