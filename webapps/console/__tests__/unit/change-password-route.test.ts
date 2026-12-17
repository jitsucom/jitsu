import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash as tokenHash } from "juava";

// JITSU-296: the change-password route checks the current password with the new password module and stores the new one as argon2id.
const mocks = vi.hoisted(() => ({
  handler: undefined as undefined | ((args: any) => Promise<any>),
  find: vi.fn(),
  update: vi.fn(),
}));
vi.mock("../../lib/api", () => {
  const route: any = {
    POST: () => ({
      handler: (handle: any) => {
        mocks.handler = handle;
        return route;
      },
    }),
    toNextApiHandler: () => undefined,
  };
  return { createRoute: () => route, assertNotLimitedKey: vi.fn() };
});
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ userPassword: { findFirst: mocks.find, update: mocks.update } }) },
}));
vi.mock("../../lib/server/log", () => ({
  getServerLog: () => ({ atError: () => ({ withCause: () => ({ log: () => {} }), log: () => {} }) }),
}));
import "../../pages/api/user/change-password";
import { hashPassword, verifyPassword } from "../../lib/server/password";

const user = { internalId: "user-1", loginProvider: "credentials" };
const change = (body: { currentPassword?: string; newPassword: string }) => mocks.handler!({ user, body });

beforeEach(() => {
  mocks.find.mockReset();
  mocks.update.mockReset();
  mocks.update.mockResolvedValue({});
});

describe("POST /api/user/change-password", () => {
  it.each([
    ["an old salted SHA-512 hash", () => tokenHash("current-pass")],
    ["an argon2id hash", () => hashPassword("current-pass")],
  ])("with %s: the right current password changes it, and the new one is stored as argon2id", async (_name, make) => {
    mocks.find.mockResolvedValue({ hash: await make(), changeAtNextLogin: false });
    await expect(change({ currentPassword: "current-pass", newPassword: "brand-new-pass" })).resolves.toEqual({
      status: "ok",
    });
    expect(mocks.update).toHaveBeenCalledTimes(1);
    const data = mocks.update.mock.calls[0][0].data;
    expect(data.hash).toMatch(/^\$argon2id\$/);
    expect(data.changeAtNextLogin).toBe(false);
    expect((await verifyPassword(data.hash, "brand-new-pass")).ok).toBe(true);
  });

  it("refuses a wrong current password and writes nothing", async () => {
    mocks.find.mockResolvedValue({ hash: tokenHash("current-pass"), changeAtNextLogin: false });
    await expect(change({ currentPassword: "not-it", newPassword: "brand-new-pass" })).rejects.toThrow(
      "Current password is invalid"
    );
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("does not ask for the current password when the user must change it at next login", async () => {
    mocks.find.mockResolvedValue({ hash: tokenHash("seeded-pass"), changeAtNextLogin: true });
    await change({ newPassword: "brand-new-pass" });
    expect(mocks.update.mock.calls[0][0].data.hash).toMatch(/^\$argon2id\$/);
  });

  it("answers that no password is set when the user has none, as before", async () => {
    mocks.find.mockResolvedValue(null);
    await expect(change({ currentPassword: "x", newPassword: "brand-new-pass" })).rejects.toThrow(
      "Password is not set"
    );
  });
});
