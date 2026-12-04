import { beforeEach, describe, expect, it, vi } from "vitest";

// The generic workspace options route serves one section: the path segment is not a free choice of stored namespace.
const mocks = vi.hoisted(() => ({
  verifyAccess: vi.fn(),
  verifyAccessWithRole: vi.fn(),
  findWorkspace: vi.fn(),
  findOptions: vi.fn(),
  updateOptions: vi.fn(),
  createOptions: vi.fn(),
  sendEmail: vi.fn(),
  handlers: {} as Record<string, any>,
}));
// Capture the handlers without replacing the behavior under test: which section is served and when the data is read.
vi.mock("../../lib/api", () => {
  const route: any = {
    GET: () => ({
      handler: (handle: unknown) => {
        mocks.handlers.GET = handle;
        return route;
      },
    }),
    POST: () => ({
      handler: (handle: unknown) => {
        mocks.handlers.POST = handle;
        return route;
      },
    }),
    toNextApiHandler: () => undefined,
  };
  return {
    createRoute: () => route,
    verifyAccess: mocks.verifyAccess,
    verifyAccessWithRole: mocks.verifyAccessWithRole,
  };
});
vi.mock("../../lib/server/db", () => ({
  db: {
    prisma: () => ({
      workspace: { findFirst: mocks.findWorkspace },
      workspaceOptions: { findFirst: mocks.findOptions, update: mocks.updateOptions, create: mocks.createOptions },
    }),
  },
}));
vi.mock("../../lib/server/mail", () => ({ sendEmail: mocks.sendEmail }));
vi.mock("../../lib/server/serverEnv", () => ({ getServerEnv: () => ({ ADMIN_EMAIL: undefined }) }));
import "../../pages/api/workspace/[workspaceIdOrSlug]/[section]/index";

const user = { internalId: "user", name: "User" };
const call = (method: "GET" | "POST", section: string, body: any = {}) =>
  mocks.handlers[method]({ query: { section, workspaceIdOrSlug: "workspace" }, user, body });

beforeEach(() => {
  for (const mock of [
    mocks.verifyAccess,
    mocks.verifyAccessWithRole,
    mocks.findWorkspace,
    mocks.findOptions,
    mocks.updateOptions,
    mocks.createOptions,
    mocks.sendEmail,
  ])
    mock.mockReset();
  mocks.findWorkspace.mockResolvedValue({ id: "workspace", slug: "workspace" });
  mocks.findOptions.mockResolvedValue({ id: "row", value: { stored: "value" } });
});

describe("workspace options route", () => {
  // The decoded segment is what the route receives, whatever spelling the request used.
  it.each(["observability-exports", "backup-retention", "another-section", ""])(
    "answers 404 for a GET of the section %j and reads nothing",
    async section => {
      await expect(call("GET", section)).rejects.toMatchObject({ status: 404 });
      expect(mocks.findOptions).not.toHaveBeenCalled();
    }
  );

  it.each(["observability-exports", "backup-retention", "another-section", ""])(
    "answers 404 for a POST to the section %j and writes nothing",
    async section => {
      await expect(call("POST", section, { endpoint: "https://example.test" })).rejects.toMatchObject({ status: 404 });
      expect(mocks.findOptions).not.toHaveBeenCalled();
      expect(mocks.updateOptions).not.toHaveBeenCalled();
      expect(mocks.createOptions).not.toHaveBeenCalled();
    }
  );

  it("still serves the data-retention section for a GET, to a member", async () => {
    await expect(call("GET", "data-retention")).resolves.toEqual({ stored: "value" });
    expect(mocks.verifyAccess).toHaveBeenCalledWith(user, "workspace");
    expect(mocks.findOptions).toHaveBeenCalledWith({
      where: { workspaceId: "workspace", namespace: "data-retention" },
    });
  });

  it("still saves the data-retention section for a POST, to an editor", async () => {
    await call("POST", "data-retention", { retentionDays: 30, backupRetentionHours: 0 });
    expect(mocks.verifyAccessWithRole).toHaveBeenCalledWith(user, "workspace", "editEntities");
    const saved = mocks.updateOptions.mock.calls[0][0];
    expect(saved.where).toEqual({ id: "row" });
    expect(saved.data.value).toMatchObject({ stored: "value", retentionDays: 30, pendingUpdate: true });
    expect(saved.data.value).not.toHaveProperty("backupRetentionHours");
  });
});
