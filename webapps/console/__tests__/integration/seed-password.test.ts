import { afterEach, describe, expect, it, vi } from "vitest";
import { deps } from "./support/harness";
import { seedUserAndWorkspace } from "../../lib/server/seed";
import { verifyPassword } from "../../lib/server/password";

// JITSU-296: the seeded first user gets an argon2id password that must be changed at the first login. Real database (an empty one).
afterEach(() => vi.unstubAllEnvs());

describe("seedUserAndWorkspace", () => {
  it("stores the seed password as argon2id, to be changed at next login, and it verifies", async () => {
    vi.stubEnv("SEED_USER_EMAIL", "seed-admin@example.com");
    vi.stubEnv("SEED_USER_PASSWORD", "seed-password-1");
    await seedUserAndWorkspace();
    const user = await deps().prisma.userProfile.findFirstOrThrow({
      where: { email: "seed-admin@example.com" },
      include: { password: true },
    });
    expect(user.password!.hash).toMatch(/^\$argon2id\$/);
    expect(user.password!.changeAtNextLogin).toBe(true);
    expect(await verifyPassword(user.password!.hash, "seed-password-1")).toEqual({ ok: true, needsRehash: false });
  });
});
