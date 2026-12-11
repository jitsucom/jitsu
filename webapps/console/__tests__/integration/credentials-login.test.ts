import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash as tokenHash, randomId } from "juava";
import { deps } from "./support/harness";
import { verifyPassword } from "../../lib/server/password";

// JITSU-296 end to end: the credentials login of next-auth, with the real authorize function and a real database. The old hash of a user is
// rewritten as argon2id after a correct login, a wrong password changes nothing, and an unknown user is refused.
let authorize: (credentials: { username: string; password: string }) => Promise<any>;
afterEach(() => vi.unstubAllEnvs());

beforeAll(async () => {
  vi.stubEnv("ENABLE_CREDENTIALS_LOGIN", "true");
  vi.resetModules();
  const { nextAuthConfig } = await import("../../lib/nextauth.config");
  const provider: any = nextAuthConfig.providers.find((p: any) => p.id === "credentials");
  expect(provider, "credentials login is enabled by ENABLE_CREDENTIALS_LOGIN").toBeTruthy();
  authorize = provider.options.authorize;
});

async function userWithHash(hash: string, extra: { changeAtNextLogin?: boolean } = {}) {
  const email = `login-${randomId(8).toLowerCase()}@example.com`;
  const user = await deps().prisma.userProfile.create({
    data: {
      email,
      name: "Login User",
      externalId: email,
      loginProvider: "credentials",
      password: { create: { hash, changeAtNextLogin: extra.changeAtNextLogin ?? false } },
    },
  });
  return { email, id: user.id };
}
const storedHash = async (userId: string) =>
  (await deps().prisma.userPassword.findFirstOrThrow({ where: { userId } })).hash;

describe("credentials login", () => {
  it("accepts an old hash and rewrites it as argon2id, which still accepts the same password", async () => {
    const legacy = tokenHash("old-login-pass");
    const { email, id } = await userWithHash(legacy, { changeAtNextLogin: true });
    const result = await authorize({ username: email, password: "old-login-pass" });
    expect(result).toMatchObject({ id, email });
    const now = await storedHash(id);
    expect(now).toMatch(/^\$argon2id\$/);
    expect((await deps().prisma.userPassword.findFirstOrThrow({ where: { userId: id } })).changeAtNextLogin).toBe(true); // untouched
    expect(await verifyPassword(now, "old-login-pass")).toEqual({ ok: true, needsRehash: false });
    // the next login uses the new hash and writes nothing
    expect(await authorize({ username: email, password: "old-login-pass" })).toMatchObject({ id });
    expect(await storedHash(id)).toBe(now);
  });

  it("refuses a wrong password and leaves the stored hash as it is", async () => {
    const legacy = tokenHash("right-pass");
    const { email, id } = await userWithHash(legacy);
    expect(await authorize({ username: email, password: "wrong-pass" })).toBeNull();
    expect(await storedHash(id)).toBe(legacy);
  });

  it("refuses an unknown user and a user with no password", async () => {
    expect(
      await authorize({ username: `nobody-${randomId(6).toLowerCase()}@example.com`, password: "anything" })
    ).toBeNull();
    const email = `nopass-${randomId(8).toLowerCase()}@example.com`;
    await deps().prisma.userProfile.create({
      data: { email, name: "No Password", externalId: email, loginProvider: "credentials" },
    });
    expect(await authorize({ username: email, password: "anything" })).toBeNull();
  });
});
