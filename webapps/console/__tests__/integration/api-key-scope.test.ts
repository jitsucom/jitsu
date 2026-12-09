import { describe, expect, it, vi } from "vitest";
import { createHash, randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import {
  assertNotLimitedKey,
  getUser,
  isPlatformAdmin,
  verifyAccess,
  verifyAccessWithRole,
  verifyAdmin,
} from "../../lib/api";
import { adminServiceAccountEmail } from "../../lib/shared/admin-service-account";
import { ConfigObjectsService } from "../../lib/server/config-objects-service";
import { api as emailTemplatesApi } from "../../pages/api/admin/email-templates/index";
import invitationsRoute from "../../pages/api/user/invitations";
import acceptRoute from "../../pages/api/user/accept";
import rejectRoute from "../../pages/api/user/reject";
import keysRoute from "../../pages/api/user/keys";
import initUserRoute from "../../pages/api/init-user";
import becomeRoute from "../../pages/api/admin/become";
import workspaceRoute from "../../pages/api/workspace/index";
import revokeSessionRoute from "../../pages/api/fb-auth/revoke-session";
import { assertCanCreateKey, resolveKeyWorkspace } from "../../lib/server/key-creation";
import { AuthChecker } from "../../lib/server/mcp-server/auth";
import { OAuthHandlers } from "../../lib/server/mcp-server/oauth";
import { principalFromAuth } from "../../lib/server/mcp-server/tools";

// the email templates are not what is tested and need the mjml renderer
vi.mock("../../lib/server/templates", () => ({}));
// revoke-session signs the account out of Firebase; only whether it is reached matters here
const signOut = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../lib/server/firebase-server", async importOriginal => ({
  ...(await importOriginal<typeof import("../../lib/server/firebase-server")>()),
  signOut,
}));

// JITSU-264: a UserApiToken used to reach every workspace of its user, and a key could mint further keys.

async function seedTwoWorkspaces() {
  const a = await seedWorkspace();
  const b = await seedWorkspace();
  // the same user belongs to both
  await deps().prisma.workspaceAccess.create({ data: { userId: a.user.internalId, workspaceId: b.workspace.id } });
  return { user: a.user, a: a.workspace, b: b.workspace };
}

async function bearerUser(userId: string, workspaceId?: string, role?: string) {
  const secret = randomId(24);
  const token = await deps().prisma.userApiToken.create({
    data: { hint: "x***", hash: createHash(secret), userId, workspaceId, role },
  });
  const req: any = { headers: { authorization: `Bearer ${token.id}:${secret}` }, query: {}, cookies: {} };
  return (await getUser({} as any, req))!;
}

describe("workspace-scoped API keys", () => {
  it("an unscoped key keeps working in every workspace of its user", async () => {
    const { user, a, b } = await seedTwoWorkspaces();
    const key = await bearerUser(user.internalId);
    expect(key.tokenWorkspaceId).toBeNull();
    await expect(verifyAccess(key, a.id)).resolves.toBeUndefined();
    await expect(verifyAccess(key, b.id)).resolves.toBeUndefined();
  });

  it("a scoped key works only in its workspace, by id and by slug", async () => {
    const { user, a, b } = await seedTwoWorkspaces();
    const key = await bearerUser(user.internalId, a.id);
    expect(key.tokenWorkspaceId).toBe(a.id);

    await expect(verifyAccess(key, a.id)).resolves.toBeUndefined();
    await expect(verifyAccess(key, a.slug!)).resolves.toBeUndefined();
    await expect(verifyAccess(key, b.id)).rejects.toMatchObject({ status: 403 });
    await expect(verifyAccess(key, b.slug!)).rejects.toMatchObject({ status: 403 });
    await expect(verifyAccessWithRole(key, a.id, "readEntities")).resolves.toMatchObject({ role: "owner" });
    await expect(verifyAccessWithRole(key, b.id, "readEntities")).rejects.toMatchObject({ status: 403 });
  });

  it("a scoped key of a platform admin does not reach other workspaces either", async () => {
    const admin = await seedWorkspace({ admin: true });
    const other = await seedWorkspace();
    const key = await bearerUser(admin.user.internalId, admin.workspace.id);
    await expect(verifyAccess(key, other.workspace.id)).rejects.toMatchObject({ status: 403 });
    await expect(verifyAccessWithRole(key, other.workspace.id, "editEntities")).rejects.toMatchObject({ status: 403 });
  });
});

describe("role-limited API keys", () => {
  it("cannot do more than its role, even for an owner", async () => {
    const { user, workspace } = await seedWorkspace(); // owner
    const analyst = await bearerUser(user.internalId, undefined, "analyst");
    const editor = await bearerUser(user.internalId, undefined, "editor");
    const unlimited = await bearerUser(user.internalId);

    expect(analyst.tokenRole).toBe("analyst");
    await expect(verifyAccessWithRole(analyst, workspace.id, "readEntities")).resolves.toMatchObject({
      role: "analyst",
    });
    await expect(verifyAccessWithRole(analyst, workspace.id, "editEntities")).rejects.toMatchObject({ status: 403 });
    await expect(verifyAccessWithRole(analyst, workspace.id, "manageUsers")).rejects.toMatchObject({ status: 403 });

    await expect(verifyAccessWithRole(editor, workspace.id, "editEntities")).resolves.toBeDefined();
    await expect(verifyAccessWithRole(editor, workspace.id, "deleteEntities")).resolves.toBeDefined();
    await expect(verifyAccessWithRole(editor, workspace.id, "manageUsers")).rejects.toMatchObject({ status: 403 });

    await expect(verifyAccessWithRole(unlimited, workspace.id, "manageUsers")).resolves.toBeDefined();
  });

  it("returns permissions capped at the key's role, so callers cannot unmask secrets or list invitation links", async () => {
    const { user, workspace } = await seedWorkspace(); // owner
    const analyst = await bearerUser(user.internalId, undefined, "analyst");
    const editor = await bearerUser(user.internalId, undefined, "editor");
    const unlimited = await bearerUser(user.internalId);
    await expect(verifyAccessWithRole(analyst, workspace.id, "readEntities")).resolves.toEqual({
      role: "analyst",
      readEntities: true,
      editEntities: false,
      deleteEntities: false,
      manageUsers: false,
    });
    await expect(verifyAccessWithRole(editor, workspace.id, "readEntities")).resolves.toMatchObject({
      role: "editor",
      editEntities: true,
      manageUsers: false,
    });
    await expect(verifyAccessWithRole(unlimited, workspace.id, "readEntities")).resolves.toMatchObject({
      role: "owner",
      manageUsers: true,
    });
  });

  it("does not raise the role of the user", async () => {
    const analystUser = await seedWorkspace({ role: "analyst" });
    const key = await bearerUser(analystUser.user.internalId, undefined, "owner");
    await expect(verifyAccessWithRole(key, analystUser.workspace.id, "editEntities")).rejects.toMatchObject({
      status: 403,
    });
  });

  // A limited key of a platform admin is not a platform admin anywhere (JITSU-264, isPlatformAdmin): it reaches the workspaces the
  // admin is a member of at the key's role, and no other workspace, not even to read. This used to expect the read to succeed,
  // which was the behaviour before verifyAccess and verifyAccessWithRole were moved to isPlatformAdmin.
  it("applies to platform admins too: no reach into a workspace the admin is not a member of, not even to read", async () => {
    const admin = await seedWorkspace({ admin: true });
    const other = await seedWorkspace();
    const key = await bearerUser(admin.user.internalId, undefined, "analyst");
    await expect(verifyAccessWithRole(key, other.workspace.id, "editEntities")).rejects.toMatchObject({ status: 403 });
    await expect(verifyAccessWithRole(key, other.workspace.id, "readEntities")).rejects.toMatchObject({ status: 403 });
    // the admin's own workspace: reads allowed, edits refused at the key's role
    await expect(verifyAccessWithRole(key, admin.workspace.id, "readEntities")).resolves.toBeDefined();
    await expect(verifyAccessWithRole(key, admin.workspace.id, "editEntities")).rejects.toMatchObject({ status: 403 });
  });
});

describe("creating keys", () => {
  it("is refused for API keys and MCP tokens, allowed from a session", () => {
    expect(() => assertCanCreateKey({ authType: "bearer" })).toThrowError(/signed-in session/);
    expect(() => assertCanCreateKey({ authType: "mcp" })).toThrowError(/signed-in session/);
    for (const authType of ["firebase", "next-auth", "oidc", undefined]) {
      expect(() => assertCanCreateKey({ authType })).not.toThrow();
    }
  });

  it("limits a key to a workspace the user belongs to, given by id or slug", async () => {
    const { user, a } = await seedTwoWorkspaces();
    const prisma = deps().prisma;
    expect(await resolveKeyWorkspace(prisma, user, undefined)).toBeUndefined();
    expect(await resolveKeyWorkspace(prisma, user, a.id)).toBe(a.id);
    expect(await resolveKeyWorkspace(prisma, user, a.slug)).toBe(a.id);
  });

  it("refuses a workspace the user does not belong to or that does not exist", async () => {
    const mine = await seedWorkspace();
    const foreign = await seedWorkspace();
    const prisma = deps().prisma;
    await expect(resolveKeyWorkspace(prisma, mine.user, foreign.workspace.id)).rejects.toMatchObject({ status: 403 });
    await expect(resolveKeyWorkspace(prisma, mine.user, "no-such-workspace")).rejects.toMatchObject({ status: 404 });
  });

  it("refuses a workspace a platform admin is not a member of, and accepts one the admin is a member of", async () => {
    const admin = await seedWorkspace({ admin: true });
    const foreign = await seedWorkspace();
    const prisma = deps().prisma;
    await expect(resolveKeyWorkspace(prisma, admin.user, foreign.workspace.id)).rejects.toMatchObject({ status: 403 });
    await expect(resolveKeyWorkspace(prisma, admin.user, foreign.workspace.slug!)).rejects.toMatchObject({
      status: 403,
    });
    expect(await resolveKeyWorkspace(prisma, admin.user, admin.workspace.id)).toBe(admin.workspace.id);
  });
});

describe("restricted keys on platform admin routes", () => {
  it("a platform admin's scoped or role-limited key is refused, an unrestricted one is not", async () => {
    const admin = await seedWorkspace({ admin: true });
    const id = admin.user.internalId;
    await expect(verifyAdmin(await bearerUser(id))).resolves.toBeUndefined();
    await expect(verifyAdmin(await bearerUser(id, admin.workspace.id))).rejects.toMatchObject({ status: 403 });
    await expect(verifyAdmin(await bearerUser(id, undefined, "analyst"))).rejects.toMatchObject({ status: 403 });
  });
});

describe("platform-admin reach follows the key limits, not just the admin flag", () => {
  it("isPlatformAdmin is true for a session and an unrestricted key, false for a limited key and for a non-admin", async () => {
    const admin = await seedWorkspace({ admin: true });
    const id = admin.user.internalId;
    expect(await isPlatformAdmin(admin.user)).toBe(true);
    expect(await isPlatformAdmin(await bearerUser(id))).toBe(true);
    expect(await isPlatformAdmin(await bearerUser(id, admin.workspace.id))).toBe(false);
    expect(await isPlatformAdmin(await bearerUser(id, undefined, "analyst"))).toBe(false);
    const member = await seedWorkspace();
    expect(await isPlatformAdmin(await bearerUser(member.user.internalId))).toBe(false);
  });

  it("an admin route that used to read the flag itself refuses a limited key", async () => {
    const admin = await seedWorkspace({ admin: true });
    const id = admin.user.internalId;
    const handle = (user: any) => (emailTemplatesApi.GET as any).handle({ user });
    await expect(handle(await bearerUser(id))).resolves.toHaveProperty("templates");
    await expect(handle(await bearerUser(id, admin.workspace.id))).rejects.toMatchObject({ status: 403 });
    await expect(handle(await bearerUser(id, undefined, "analyst"))).rejects.toMatchObject({ status: 403 });
  });

  it("the workspace list of an admin's limited key is the admin's own, not every workspace", async () => {
    const admin = await seedWorkspace({ admin: true });
    const other = await seedWorkspace();
    const svc = new ConfigObjectsService({ prisma: deps().prisma });
    const ids = async (user: any) => (await svc.listWorkspaces(user, {})).workspaces.map((w: any) => w.id);
    expect(await ids(await bearerUser(admin.user.internalId))).toContain(other.workspace.id);
    expect(await ids(await bearerUser(admin.user.internalId, admin.workspace.id))).not.toContain(other.workspace.id);
    expect(await ids(await bearerUser(admin.user.internalId, undefined, "analyst"))).not.toContain(other.workspace.id);
  });
});

// Prisma drops a filter whose value is undefined, so `findFirst({ where: { id: undefined } })` returns the first profile
// and `workspaceAccess.findMany({ where: { userId: undefined } })` returns every membership. A principal without an
// internalId (a verified Firebase token before create-user has linked the account) must be refused before either runs.
describe("a principal without an internalId fails closed", () => {
  const withoutId = (user: any) => ({ ...user, internalId: undefined } as any);

  it("isPlatformAdmin and verifyAdmin throw instead of matching an unrelated profile", async () => {
    // an admin profile exists, and so does a non-admin one: whichever the unfiltered query picks, the answer must not depend on it
    await seedWorkspace({ admin: true });
    const member = await seedWorkspace();
    const user = withoutId(member.user);
    await expect(isPlatformAdmin(user)).rejects.toThrow(/internalId/);
    await expect(verifyAdmin(user)).rejects.toThrow(/internalId/);
  });

  it("the unfiltered admin lookup is never reached", async () => {
    const member = await seedWorkspace();
    const findFirst = vi.spyOn(deps().prisma.userProfile, "findFirst");
    try {
      await expect(isPlatformAdmin(withoutId(member.user))).rejects.toThrow(/internalId/);
      expect(findFirst).not.toHaveBeenCalled();
    } finally {
      findFirst.mockRestore();
    }
  });

  it("listing workspaces throws instead of listing every membership or every workspace", async () => {
    await seedWorkspace({ admin: true });
    const member = await seedWorkspace();
    const svc = new ConfigObjectsService({ prisma: deps().prisma });
    await expect(svc.listWorkspaces(withoutId(member.user), {})).rejects.toThrow(/internalId/);
  });

  it("the admin service account keeps its reach without a profile", async () => {
    const svc = { ...(await seedWorkspace()).user, internalId: adminServiceAccountEmail, loginProvider: "admin/token" };
    await expect(isPlatformAdmin(svc)).resolves.toBe(true);
    await expect(verifyAdmin(svc)).resolves.toBeUndefined();
  });
});

describe("restricted keys through MCP", () => {
  async function mcpPrincipal(userId: string, workspaceId?: string, role?: string) {
    const secret = randomId(24);
    const token = await deps().prisma.userApiToken.create({
      data: { hint: "x***", hash: createHash(secret), userId, workspaceId, role },
    });
    const res: any = { headersSent: false, setHeader() {}, status: () => res, json: () => res };
    const info = await new AuthChecker(deps().prisma, () => {}).requireAccessToken(
      { headers: { authorization: `Bearer ${token.id}:${secret}` } } as any,
      res
    );
    return principalFromAuth(info);
  }

  it("keeps the workspace scope and the role limit of the key", async () => {
    const { user, a, b } = await seedTwoWorkspaces();
    const scoped = await mcpPrincipal(user.internalId, a.id);
    await expect(verifyAccess(scoped, a.id)).resolves.toBeUndefined();
    await expect(verifyAccess(scoped, b.id)).rejects.toMatchObject({ status: 403 });

    const analyst = await mcpPrincipal(user.internalId, undefined, "analyst");
    await expect(verifyAccessWithRole(analyst, a.id, "readEntities")).resolves.toBeDefined();
    await expect(verifyAccessWithRole(analyst, a.id, "editEntities")).rejects.toMatchObject({ status: 403 });

    const unrestricted = await mcpPrincipal(user.internalId);
    await expect(verifyAccessWithRole(unrestricted, b.id, "editEntities")).resolves.toBeDefined();
  });
});

describe("approving an OAuth client", () => {
  it("is refused to an API key", async () => {
    const { user } = await seedWorkspace();
    const secret = randomId(24);
    const token = await deps().prisma.userApiToken.create({
      data: { hint: "x***", hash: createHash(secret), userId: user.internalId, role: "analyst" },
    });
    const res: any = {
      statusCode: 200,
      body: undefined,
      setHeader() {},
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        this.body = payload;
        return this;
      },
    };
    const req: any = {
      method: "POST",
      headers: { authorization: `Bearer ${token.id}:${secret}` },
      query: {},
      cookies: {},
      body: {
        client_id: "x",
        redirect_uri: "https://example.com/cb",
        code_challenge: "c",
        code_challenge_method: "S256",
      },
    };
    const handlers = new OAuthHandlers({
      prisma: deps().prisma,
      kv: {},
      accessTokenTtlSec: 3600,
      refreshTokenTtlDays: 30,
    } as any);
    await handlers.approve(req, res);
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ error: "forbidden" });
  });
});

describe("account-level endpoints and limited keys", () => {
  async function call(handler: any, method: string, key: string, body?: any, query: any = {}) {
    const headers = { authorization: `Bearer ${key}` };
    const res: any = {
      statusCode: 200,
      body: undefined as any,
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
      end() {},
    };
    await handler({ method, headers, query, body, cookies: {}, url: "/" }, res);
    return res;
  }

  async function keyString(userId: string, workspaceId?: string, role?: string) {
    const secret = randomId(24);
    const token = await deps().prisma.userApiToken.create({
      data: { hint: "x***", hash: createHash(secret), userId, workspaceId, role },
    });
    return `${token.id}:${secret}`;
  }

  it("assertNotLimitedKey refuses scoped and role-limited keys, not sessions or unrestricted keys", async () => {
    const { user, a } = await seedTwoWorkspaces();
    const scoped = await bearerUser(user.internalId, a.id);
    const roleLimited = await bearerUser(user.internalId, undefined, "editor");
    const unrestricted = await bearerUser(user.internalId);
    expect(() => assertNotLimitedKey(scoped)).toThrow(/limited/);
    expect(() => assertNotLimitedKey(roleLimited)).toThrow(/limited/);
    expect(() => assertNotLimitedKey(unrestricted)).not.toThrow();
    expect(() => assertNotLimitedKey({ ...unrestricted, authType: "next-auth" } as any)).not.toThrow();
  });

  it("a key limited to workspace A cannot read, accept or reject an invitation to workspace B", async () => {
    const { user, a, b } = await seedTwoWorkspaces();
    const invited = await deps().prisma.invitationToken.create({
      data: { token: `inv-${randomId(12)}`, email: user.email, workspaceId: b.id, role: "owner" },
    });
    const scoped = await keyString(user.internalId, a.id);
    const analyst = await keyString(user.internalId, undefined, "analyst");
    for (const key of [scoped, analyst]) {
      const list = await call(invitationsRoute, "GET", key);
      expect(list.statusCode).toBe(403);
      expect(JSON.stringify(list.body ?? "")).not.toContain(invited.token);
      expect((await call(acceptRoute, "POST", key, { invitationToken: invited.token })).statusCode).toBe(403);
      expect((await call(rejectRoute, "POST", key, { invitationToken: invited.token })).statusCode).toBe(403);
    }
    const stored = await deps().prisma.invitationToken.findUniqueOrThrow({ where: { id: invited.id } });
    expect(stored.usedBy).toBeNull();
  });

  it("a limited key cannot create a workspace, an unrestricted key can", async () => {
    const { user, a } = await seedTwoWorkspaces();
    const before = await deps().prisma.workspaceAccess.count({ where: { userId: user.internalId } });
    const body = () => ({ name: `Created ${randomId(6)}`, slug: `created-${randomId(8).toLowerCase()}` });
    for (const key of [
      await keyString(user.internalId, a.id),
      await keyString(user.internalId, undefined, "analyst"),
    ]) {
      expect((await call(workspaceRoute, "POST", key, body())).statusCode).toBe(403);
    }
    expect(await deps().prisma.workspaceAccess.count({ where: { userId: user.internalId } })).toBe(before);
    const ok = await call(workspaceRoute, "POST", await keyString(user.internalId), body());
    expect(ok.statusCode).toBe(200);
    expect(await deps().prisma.workspaceAccess.count({ where: { userId: user.internalId } })).toBe(before + 1);
  });

  it("a limited key cannot sign the account out of every session", async () => {
    const { user, a } = await seedTwoWorkspaces();
    signOut.mockClear();
    for (const key of [
      await keyString(user.internalId, a.id),
      await keyString(user.internalId, undefined, "analyst"),
    ]) {
      expect((await call(revokeSessionRoute, "GET", key)).statusCode).toBe(403);
    }
    expect(signOut).not.toHaveBeenCalled();
  });

  it("a limited key of a platform admin cannot become another user", async () => {
    const admin = await seedWorkspace({ admin: true });
    const scoped = await keyString(admin.user.internalId, admin.workspace.id);
    const analyst = await keyString(admin.user.internalId, undefined, "analyst");
    for (const key of [scoped, analyst]) {
      const res = await call(becomeRoute, "POST", key, { externalId: admin.user.externalId });
      expect(res.statusCode).toBe(403);
      expect(JSON.stringify(res.body)).toMatch(/limited to a workspace or role/);
    }
  });

  it("an unrestricted key and the user's own invitations keep working", async () => {
    const { user, b } = await seedTwoWorkspaces();
    const invited = await deps().prisma.invitationToken.create({
      data: { token: `inv-${randomId(12)}`, email: user.email, workspaceId: b.id, role: "owner" },
    });
    const list = await call(invitationsRoute, "GET", await keyString(user.internalId));
    expect(list.statusCode).toBe(200);
    expect(JSON.stringify(list.body)).toContain(invited.token);
  });

  it("a limited key cannot list, rename or delete the user's keys", async () => {
    const { user, a } = await seedTwoWorkspaces();
    const unrestricted = await keyString(user.internalId);
    const unrestrictedId = unrestricted.split(":")[0];
    const scoped = await keyString(user.internalId, a.id);
    expect((await call(initUserRoute, "GET", scoped)).statusCode).toBe(403);
    expect((await call(keysRoute, "GET", scoped)).statusCode).toBe(403);
    expect((await call(keysRoute, "PATCH", scoped, { name: "x" }, { id: unrestrictedId })).statusCode).toBe(403);
    expect((await call(keysRoute, "DELETE", scoped, undefined, { id: unrestrictedId })).statusCode).toBe(403);
    expect(await deps().prisma.userApiToken.count({ where: { id: unrestrictedId } })).toBe(1);
    expect((await call(keysRoute, "GET", unrestricted)).statusCode).toBe(200);
  });
});
