import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { getUser, verifyAccessWithRole, verifyAdmin } from "../../lib/api";
import changePasswordRoute from "../../pages/api/user/change-password";
import keysRoute from "../../pages/api/user/keys";
import cliKeyRoute from "../../pages/api/user/cli-key";
import workspaceRoute from "../../pages/api/workspace/index";
import meRoute from "../../pages/api/me";
import healthcheckDbRoute from "../../pages/api/healthcheck/db";
import domainsReportRoute from "../../pages/api/admin/domains-report";
import emailTemplateRoute from "../../pages/api/admin/email-templates/[template]";
import adminUsersRoute from "../../pages/api/admin/users";
import notificationsRoute from "../../pages/api/admin/notifications";
import catalogRefreshRoute from "../../pages/api/admin/catalog-refresh";
import emailTemplatesIndexRoute from "../../pages/api/admin/email-templates/index";
import eventsLogInitRoute from "../../pages/api/admin/events-log-init";
import eventsLogTrimRoute from "../../pages/api/admin/events-log-trim";
import syncLogsTrimRoute from "../../pages/api/admin/sync-logs-trim";
import exportRoute from "../../pages/api/admin/export/[name]/index";

// JITSU-288: guards of JITSU-264 (workspace-scoped and role-limited API keys) that no test failed without. A reviewer
// reverted each guard one at a time and every test still passed. Each test below fails when its guard is reverted; the
// guard is named in the test. The routes are called through their real handlers, with real keys and a real database.

// admin/sync-logs-trim loads its query with require("....sql"), which the console's webpack config turns into the file's text. Node
// cannot parse an .sql file as JavaScript, so the same is done here, before the routes are imported (vi.hoisted runs first).
// admin/catalog-refresh reads SYNCS_ENABLED once when it is imported and answers 200 without reaching the guard when it is off,
// so it is turned on for this file.
vi.hoisted(() => {
  vi.stubEnv("SYNCS_ENABLED", "true");
  const Module = (process as any).getBuiltinModule("node:module");
  const fs = (process as any).getBuiltinModule("node:fs");
  Module._extensions[".sql"] = (m: any, filename: string) => {
    m.exports = fs.readFileSync(filename, "utf8");
  };
});

// The email templates are not what is tested: one template reduced to what mjml needs, so that the unrestricted admin
// request of the email-template route is a real success and not a failure that happens to carry another message.
vi.mock("../../lib/server/templates", async () => {
  const { createElement: h } = await import("react");
  return {
    GuardTemplate: () =>
      h(
        "mjml",
        null,
        h("mj-body", null, h("mj-section", null, h("mj-column", null, h("mj-text", null, "guard-test-template"))))
      ),
  };
});
// A browser session is a principal that is not a key: getUser takes it from here when there is no Authorization header.
const session = vi.hoisted(() => ({ user: undefined as any }));
// Firebase is stubbed completely: admin/users lists the users of the real project through the Admin SDK, and a developer's
// shared Firebase settings would otherwise send the unrestricted request to it.
const firebaseUsers = vi.hoisted(() => [
  {
    uid: "fb-1",
    email: "one@example.com",
    displayName: "One",
    metadata: { creationTime: "2026-01-02T03:04:05.000Z" },
    customClaims: { internalId: "internal-1" },
  },
  {
    uid: "fb-2",
    email: "two@example.com",
    displayName: "Two",
    metadata: { creationTime: "2026-02-03T04:05:06.000Z" },
    customClaims: { internalId: "internal-2" },
  },
]);
vi.mock("../../lib/server/firebase-server", async importOriginal => ({
  ...(await importOriginal<typeof import("../../lib/server/firebase-server")>()),
  isFirebaseEnabled: () => true,
  getFirebaseUser: async () => session.user,
  firebase: () => ({ auth: () => ({ listUsers: async () => ({ users: firebaseUsers, pageToken: undefined }) }) }),
}));

beforeEach(() => {
  session.user = undefined;
});

const asSession = (user: any) => {
  session.user = { ...user, authType: "firebase", tokenId: undefined };
};

async function seedTwoWorkspaces() {
  const a = await seedWorkspace();
  const b = await seedWorkspace();
  await deps().prisma.workspaceAccess.create({ data: { userId: a.user.internalId, workspaceId: b.workspace.id } });
  return { user: a.user, a: a.workspace, b: b.workspace };
}

async function keyString(userId: string, workspaceId?: string, role?: string) {
  const secret = randomId(24);
  const token = await deps().prisma.userApiToken.create({
    data: { hint: "x***", hash: createHash(secret), userId, workspaceId, role },
  });
  return `${token.id}:${secret}`;
}

async function bearerUser(key: string) {
  return (await getUser({} as any, { headers: { authorization: `Bearer ${key}` }, query: {}, cookies: {} } as any))!;
}

/** Calls a route handler as a key (`key` given) or as the signed-in session (`key` undefined). */
async function call(handler: any, method: string, key: string | undefined, body?: any, query: any = {}) {
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    written: "",
    headers: {} as Record<string, any>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(b: any) {
      this.body = b;
      return this;
    },
    send(b: any) {
      this.body = b;
      return this;
    },
    setHeader(k: string, v: any) {
      this.headers[k] = v;
    },
    getHeader(k: string) {
      return this.headers[k];
    },
    writeHead(code: number) {
      this.statusCode = code;
    },
    write(chunk: string) {
      this.written += chunk;
    },
    end() {},
  };
  const headers: Record<string, string> = { host: "localhost", ...(key ? { authorization: `Bearer ${key}` } : {}) };
  // a remote address: events-log-init and events-log-trim let a call from the machine itself (the cron job) skip the guard
  await handler({ method, headers, query, body, cookies: {}, url: "/", socket: { remoteAddress: "203.0.113.7" } }, res);
  return res;
}

const text = (res: any) => (typeof res.body === "string" ? res.body : JSON.stringify(res.body ?? ""));
const LIMITED = /limited to a workspace or role/;
const NOT_FOR_ADMIN = /limited and can't be used for admin operations/;

describe("a limited key cannot change the password (assertNotLimitedKey in user/change-password)", () => {
  it("is refused, and the password stays; an unrestricted key can change it", async () => {
    const { user, a } = await seedTwoWorkspaces();
    await deps().prisma.userPassword.create({ data: { userId: user.internalId, hash: createHash("old-password-1") } });
    const stored = async () =>
      (await deps().prisma.userPassword.findFirstOrThrow({ where: { userId: user.internalId } })).hash;
    const before = await stored();
    const body = { currentPassword: "old-password-1", newPassword: "new-password-1" };
    for (const key of [
      await keyString(user.internalId, a.id),
      await keyString(user.internalId, undefined, "analyst"),
    ]) {
      const res = await call(changePasswordRoute, "POST", key, body);
      expect(res.statusCode).toBe(403);
      expect(text(res)).toMatch(LIMITED);
    }
    expect(await stored()).toBe(before);

    const ok = await call(changePasswordRoute, "POST", await keyString(user.internalId), body);
    expect(ok.statusCode).toBe(200);
    expect(await stored()).not.toBe(before);
  });
});

describe("a key cannot create keys, through the handlers (assertCanCreateKey in user/keys and user/cli-key)", () => {
  it("POST /api/user/keys refuses an unrestricted, a scoped and a role-limited key, and writes nothing", async () => {
    const { user, a } = await seedTwoWorkspaces();
    const count = () => deps().prisma.userApiToken.count({ where: { userId: user.internalId } });
    const keys = [
      await keyString(user.internalId),
      await keyString(user.internalId, a.id),
      await keyString(user.internalId, undefined, "analyst"),
    ];
    const before = await count();
    for (const key of keys) {
      const res = await call(keysRoute, "POST", key, { name: "minted" });
      expect(res.statusCode).toBe(403);
      expect(text(res)).toMatch(/signed-in session/);
    }
    expect(await count()).toBe(before);
  });

  it("GET /api/user/cli-key refuses a key and writes nothing, and works for a session", async () => {
    const { user, a } = await seedTwoWorkspaces();
    const cliKeys = () => deps().prisma.userApiToken.count({ where: { userId: user.internalId, type: "cli" } });
    for (const key of [await keyString(user.internalId), await keyString(user.internalId, a.id)]) {
      const res = await call(cliKeyRoute, "GET", key);
      expect(res.statusCode).toBe(403);
      expect(text(res)).toMatch(/signed-in session/);
    }
    expect(await cliKeys()).toBe(0);

    asSession(user);
    const ok = await call(cliKeyRoute, "GET", undefined);
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toMatchObject({ type: "cli" });
    expect(await cliKeys()).toBe(1);
  });
});

describe("a key created through the API keeps its workspace and role (keys.ts stores them)", () => {
  it("stores workspaceId and role, shows them in the response, and the new key is limited when used", async () => {
    const { user, a, b } = await seedTwoWorkspaces();
    asSession(user);
    const res = await call(keysRoute, "POST", undefined, { name: "scoped", workspaceId: a.slug, role: "analyst" });
    expect(res.statusCode).toBe(200);
    // given by slug, stored by id
    expect(res.body).toMatchObject({ workspaceId: a.id, role: "analyst" });
    expect(await deps().prisma.userApiToken.findUniqueOrThrow({ where: { id: res.body.id } })).toMatchObject({
      workspaceId: a.id,
      role: "analyst",
    });

    const principal = await bearerUser(`${res.body.id}:${res.body.plaintext}`);
    expect(principal).toMatchObject({ tokenWorkspaceId: a.id, tokenRole: "analyst" });
    await expect(verifyAccessWithRole(principal, a.id, "readEntities")).resolves.toMatchObject({ role: "analyst" });
    await expect(verifyAccessWithRole(principal, a.id, "editEntities")).rejects.toMatchObject({ status: 403 });
    await expect(verifyAccessWithRole(principal, b.id, "readEntities")).rejects.toMatchObject({ status: 403 });
  });

  it("an unscoped key from a session stays unscoped", async () => {
    const { user } = await seedTwoWorkspaces();
    asSession(user);
    const res = await call(keysRoute, "POST", undefined, { name: "plain" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ workspaceId: null, role: null });
  });
});

describe("a limited key of a platform admin is refused by the admin routes that moved to verifyAdmin", () => {
  // Each route with what its success looks like: the unrestricted admin key must get a real answer, so that a route that
  // fails after the guard (a broken success path) cannot pass for "the guard let it through".
  const routes: [string, any, string, any, (res: any) => void][] = [
    [
      "healthcheck/db",
      healthcheckDbRoute,
      "GET",
      {},
      res => {
        expect(res.statusCode).toBe(200);
        expect(res.body).toHaveProperty("pgBouncer");
      },
    ],
    [
      "admin/domains-report",
      domainsReportRoute,
      "GET",
      {},
      res => {
        expect(res.statusCode).toBe(200);
        expect(Array.isArray(JSON.parse(res.written))).toBe(true);
      },
    ],
    [
      "admin/email-templates/[template]",
      emailTemplateRoute,
      "POST",
      { template: "GuardTemplate" },
      res => {
        expect(res.statusCode).toBe(200);
        expect(res.body.html).toContain("guard-test-template");
      },
    ],
    [
      "admin/users",
      adminUsersRoute,
      "GET",
      {},
      res => {
        expect(res.statusCode).toBe(200);
        expect(res.body.users.map((u: any) => [u.externalId, u.internalId, u.email])).toEqual([
          ["fb-1", "internal-1", "one@example.com"],
          ["fb-2", "internal-2", "two@example.com"],
        ]);
      },
    ],
  ];

  it.each(routes)("%s", async (_name, handler, method, query, expectOk) => {
    const admin = await seedWorkspace({ admin: true });
    const id = admin.user.internalId;
    const body = method === "POST" ? { props: {} } : undefined;
    for (const key of [await keyString(id, admin.workspace.id), await keyString(id, undefined, "analyst")]) {
      const res = await call(handler, method, key, body, query);
      expect(res.statusCode, `${_name}: a limited key must be refused`).toBeGreaterThanOrEqual(400);
      // the reason is the limited key, not a failure somewhere after the guard
      expect(text(res)).toMatch(NOT_FOR_ADMIN);
    }
    // the same admin with an unrestricted key gets a real answer
    expectOk(await call(handler, method, await keyString(id), body, query));
  });

  it("healthcheck/db answers an unrestricted admin key and refuses an unrestricted key of a non-admin", async () => {
    const admin = await seedWorkspace({ admin: true });
    const ok = await call(healthcheckDbRoute, "GET", await keyString(admin.user.internalId));
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toHaveProperty("pgBouncer");
    const member = await seedWorkspace();
    const refused = await call(healthcheckDbRoute, "GET", await keyString(member.user.internalId));
    expect(refused.statusCode).toBe(403);
    expect(text(refused)).toMatch(/is not an admin/);
  });
});

// The other routes that call verifyAdmin. They have side effects (a catalog refresh reaches the network, the trims delete rows,
// the init creates tables, notifications writes), so only the refusal is called: a limited key of an admin must be stopped by
// the guard before anything runs, and the guard's own message (not any status >= 400) is what shows it was the guard.
describe("a limited key of a platform admin is refused by the remaining verifyAdmin routes", () => {
  const routes: [string, any, string, any][] = [
    ["admin/export/[name] (GET)", exportRoute, "GET", { name: "functions" }],
    ["admin/export/[name] (OPTIONS)", exportRoute, "OPTIONS", { name: "functions" }],
    ["admin/notifications", notificationsRoute, "GET", { dryRun: "true" }],
    ["admin/catalog-refresh", catalogRefreshRoute, "GET", {}],
    ["admin/events-log-init", eventsLogInitRoute, "GET", {}],
    ["admin/events-log-trim", eventsLogTrimRoute, "GET", {}],
    ["admin/sync-logs-trim", syncLogsTrimRoute, "GET", {}],
    ["admin/email-templates", emailTemplatesIndexRoute, "GET", {}],
  ];

  it.each(routes)("%s", async (name, handler, method, query) => {
    const admin = await seedWorkspace({ admin: true });
    const id = admin.user.internalId;
    for (const key of [await keyString(id, admin.workspace.id), await keyString(id, undefined, "analyst")]) {
      const res = await call(handler, method, key, undefined, query);
      expect(res.statusCode, `${name}: a limited key must be refused`).toBeGreaterThanOrEqual(400);
      expect(text(res)).toMatch(NOT_FOR_ADMIN);
    }
  });

  it("admin/email-templates answers an unrestricted admin key, so its refusal above is the guard and not a broken route", async () => {
    const admin = await seedWorkspace({ admin: true });
    const res = await call(emailTemplatesIndexRoute, "GET", await keyString(admin.user.internalId));
    expect(res.statusCode).toBe(200);
    expect(res.body.templates).toContain("GuardTemplate");
  });
});

describe("verifyAdmin says why a limited key is refused (the explicit throw)", () => {
  it("names the key limit for a limited key of an admin and the missing admin flag for a non-admin", async () => {
    const admin = await seedWorkspace({ admin: true });
    const limited = await bearerUser(await keyString(admin.user.internalId, undefined, "analyst"));
    await expect(verifyAdmin(limited)).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(NOT_FOR_ADMIN),
    });
    const member = await seedWorkspace();
    const plain = await bearerUser(await keyString(member.user.internalId));
    await expect(verifyAdmin(plain)).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/is not an admin/),
    });
  });
});

describe("the workspace lists of an admin's limited key are the admin's own (isPlatformAdmin in workspace and me)", () => {
  async function setup() {
    const admin = await seedWorkspace({ admin: true });
    const other = await seedWorkspace();
    return {
      admin,
      other,
      unrestricted: await keyString(admin.user.internalId),
      limited: [
        await keyString(admin.user.internalId, admin.workspace.id),
        await keyString(admin.user.internalId, undefined, "analyst"),
      ],
    };
  }

  it("GET /api/workspace", async () => {
    const { admin, other, unrestricted, limited } = await setup();
    const all = await call(workspaceRoute, "GET", unrestricted);
    expect(all.statusCode).toBe(200);
    expect(text(all)).toContain(other.workspace.id);
    for (const key of limited) {
      const res = await call(workspaceRoute, "GET", key);
      expect(res.statusCode).toBe(200);
      expect(text(res)).toContain(admin.workspace.id);
      expect(text(res)).not.toContain(other.workspace.id);
    }
  });

  it("GET /api/me?workspaces=true", async () => {
    const { admin, other, unrestricted, limited } = await setup();
    const ids = (res: any) => (res.body.workspaces ?? []).map((w: any) => w.id);
    const all = await call(meRoute, "GET", unrestricted, undefined, { workspaces: "true" });
    expect(ids(all)).toContain(other.workspace.id);
    for (const key of limited) {
      const res = await call(meRoute, "GET", key, undefined, { workspaces: "true" });
      expect(ids(res)).toContain(admin.workspace.id);
      expect(ids(res)).not.toContain(other.workspace.id);
    }
  });
});

describe("the role cap tells the branches apart (limitToTokenRole)", () => {
  // This test pins what the code does today. It is a design question whether it should: the comment on isPlatformAdmin says a
  // limited key of an admin must not carry admin reach and that userProfile.admin must not be read for it, yet verifyAccess
  // and verifyAccessWithRole do read it, so an admin's limited key reaches workspaces the admin is not a member of, capped at
  // the key's role. If the behaviour is changed, or the comment, on purpose, this test is the one to change with it.
  it("an admin without a membership gets the permissions of the key's role, not an owner's", async () => {
    const admin = await seedWorkspace({ admin: true });
    const foreign = await seedWorkspace();
    const analyst = await bearerUser(await keyString(admin.user.internalId, undefined, "analyst"));
    const editor = await bearerUser(await keyString(admin.user.internalId, undefined, "editor"));
    const unrestricted = await bearerUser(await keyString(admin.user.internalId));
    // the admin has no membership in the foreign workspace: the answer comes from the admin branch
    await expect(verifyAccessWithRole(analyst, foreign.workspace.id, "readEntities")).resolves.toEqual({
      role: "analyst",
      readEntities: true,
      editEntities: false,
      deleteEntities: false,
      manageUsers: false,
    });
    await expect(verifyAccessWithRole(editor, foreign.workspace.id, "readEntities")).resolves.toMatchObject({
      role: "editor",
      editEntities: true,
      manageUsers: false,
    });
    await expect(verifyAccessWithRole(unrestricted, foreign.workspace.id, "readEntities")).resolves.toMatchObject({
      role: "owner",
      manageUsers: true,
    });
  });

  it("never raises the role of the user, and lowers a higher one to the key's", async () => {
    const analystMember = await seedWorkspace({ role: "analyst" });
    const ownerKey = await bearerUser(await keyString(analystMember.user.internalId, undefined, "owner"));
    await expect(verifyAccessWithRole(ownerKey, analystMember.workspace.id, "readEntities")).resolves.toEqual({
      role: "analyst",
      readEntities: true,
      editEntities: false,
      deleteEntities: false,
      manageUsers: false,
    });

    const editorMember = await seedWorkspace({ role: "editor" });
    const analystKey = await bearerUser(await keyString(editorMember.user.internalId, undefined, "analyst"));
    await expect(verifyAccessWithRole(analystKey, editorMember.workspace.id, "readEntities")).resolves.toMatchObject({
      role: "analyst",
      editEntities: false,
      deleteEntities: false,
    });
  });
});
