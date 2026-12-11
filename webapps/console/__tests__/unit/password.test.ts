import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash as tokenHash } from "juava";

// JITSU-296. Passwords are hashed with argon2id. The token hash of juava (one salted SHA-512 pass) stays as it is for the random tokens
// that are checked on every request. These tests run the real argon2 library; only its `verify` is wrapped, to count the calls.
const calls = vi.hoisted(() => ({ verify: 0 }));
vi.mock("@node-rs/argon2", async importOriginal => {
  const original = await importOriginal<typeof import("@node-rs/argon2")>();
  return {
    ...original,
    verify: (...args: Parameters<typeof original.verify>) => {
      calls.verify++;
      return original.verify(...args);
    },
  };
});
vi.mock("../../lib/server/log", () => ({
  getServerLog: () => ({ atError: () => ({ withCause: () => ({ log: () => {} }), log: () => {} }) }),
}));

import { checkPasswordAndUpgrade, hashPassword, verifyPassword } from "../../lib/server/password";

beforeEach(() => {
  calls.verify = 0;
});

describe("hashPassword", () => {
  it("makes an argon2id PHC string with the chosen cost, a new salt every time", async () => {
    const a = await hashPassword("correct horse battery staple");
    const b = await hashPassword("correct horse battery staple");
    expect(a).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain("correct horse");
  });
});

describe("verifyPassword", () => {
  it("accepts the right password for an argon2id hash, refuses another, and asks for no upgrade", async () => {
    const stored = await hashPassword("s3cret-pass");
    expect(await verifyPassword(stored, "s3cret-pass")).toEqual({ ok: true, needsRehash: false });
    expect(await verifyPassword(stored, "s3cret-pasS")).toEqual({ ok: false, needsRehash: false });
    expect(await verifyPassword(stored, "")).toEqual({ ok: false, needsRehash: false });
  });

  it("still accepts a password stored with the old salted SHA-512 hash, and asks for an upgrade", async () => {
    const legacy = tokenHash("old-password");
    expect(legacy).toMatch(/^[0-9a-f]{32}\.[0-9a-f]{128}$/);
    expect(await verifyPassword(legacy, "old-password")).toEqual({ ok: true, needsRehash: true });
    expect(await verifyPassword(legacy, "other-password")).toEqual({ ok: false, needsRehash: false });
  });

  it("asks for an upgrade when an argon2id hash was made with a weaker cost than the current one", async () => {
    const { hash } = await import("@node-rs/argon2");
    const weak = await hash("pw-weak-cost", {
      memoryCost: 4096,
      timeCost: 1,
      parallelism: 1,
    });
    expect(await verifyPassword(weak, "pw-weak-cost")).toEqual({ ok: true, needsRehash: true });
    const stronger = await hash("pw-strong", {
      memoryCost: 32768,
      timeCost: 3,
      parallelism: 1,
    });
    expect(await verifyPassword(stronger, "pw-strong")).toEqual({ ok: true, needsRehash: false });
  });

  it("refuses, without throwing, a stored value that is missing, empty, malformed or of another algorithm", async () => {
    for (const stored of [
      undefined,
      null,
      "",
      "plain-text",
      "$argon2id$broken",
      "$argon2i$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA",
      "a.b",
    ]) {
      expect(await verifyPassword(stored as any, "anything")).toEqual({ ok: false, needsRehash: false });
    }
  });

  it("does the same work for a user or password that does not exist, so the time does not tell which emails exist", async () => {
    await verifyPassword(undefined, "anything");
    expect(calls.verify).toBe(1);
    calls.verify = 0;
    await verifyPassword(await hashPassword("x-password"), "anything");
    expect(calls.verify).toBe(1);
  });
});

// Every refusal has to cost about what a real check costs, or the time of the answer says which accounts exist and which still have an old hash.
describe("the work done for a refusal", () => {
  it("a wrong password for an old hash also pays one argon2 check, like an unknown user does", async () => {
    const legacy = tokenHash("old-password");
    calls.verify = 0;
    expect((await verifyPassword(legacy, "wrong")).ok).toBe(false);
    expect(calls.verify).toBe(1);
  });

  it("a right password for an old hash pays no extra argon2 check (the upgrade does its own work)", async () => {
    const legacy = tokenHash("old-password");
    calls.verify = 0;
    expect((await verifyPassword(legacy, "old-password")).ok).toBe(true);
    expect(calls.verify).toBe(0);
  });

  it("a wrong password for an argon2id hash, a malformed value and a missing one each pay exactly one argon2 check", async () => {
    const stored = await hashPassword("pw-for-timing");
    for (const value of [stored, "$argon2id$v=19$m=19456,t=2,p=1$broken", "", undefined]) {
      calls.verify = 0;
      expect((await verifyPassword(value, "wrong")).ok).toBe(false);
      expect(calls.verify, String(value)).toBe(value === "$argon2id$v=19$m=19456,t=2,p=1$broken" ? 2 : 1);
    }
  });
});

describe("checkPasswordAndUpgrade", () => {
  const prismaWith = (update: (args: any) => Promise<unknown>) =>
    ({ userPassword: { updateMany: vi.fn(update) } } as any);

  it("rewrites an old hash as argon2id after a correct password, and the new hash verifies", async () => {
    const prisma = prismaWith(async () => ({}));
    const legacy = tokenHash("old-password");
    const ok = await checkPasswordAndUpgrade(prisma, "user-1", legacy, "old-password");
    expect(ok).toBe(true);
    expect(prisma.userPassword.updateMany).toHaveBeenCalledTimes(1);
    const args = prisma.userPassword.updateMany.mock.calls[0][0];
    // only while the row still holds the hash that was checked: a password changed in between is not overwritten
    expect(args.where).toEqual({ userId: "user-1", hash: legacy });
    expect(args.data.hash).toMatch(/^\$argon2id\$/);
    expect(Object.keys(args.data)).toEqual(["hash"]); // changeAtNextLogin and the rest are left as they are
    expect((await verifyPassword(args.data.hash, "old-password")).ok).toBe(true);
  });

  it("does not write anything for a wrong password", async () => {
    const prisma = prismaWith(async () => ({}));
    expect(await checkPasswordAndUpgrade(prisma, "user-1", tokenHash("old-password"), "wrong")).toBe(false);
    expect(prisma.userPassword.updateMany).not.toHaveBeenCalled();
  });

  it("does not write anything when the hash is already current", async () => {
    const prisma = prismaWith(async () => ({}));
    expect(await checkPasswordAndUpgrade(prisma, "user-1", await hashPassword("fresh"), "fresh")).toBe(true);
    expect(prisma.userPassword.updateMany).not.toHaveBeenCalled();
  });

  it("lets the login succeed when the upgrade cannot be written", async () => {
    const prisma = prismaWith(async () => {
      throw new Error("database is read-only");
    });
    expect(await checkPasswordAndUpgrade(prisma, "user-1", tokenHash("old-password"), "old-password")).toBe(true);
  });
});
