import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "juava";
import { db } from "../../lib/server/db";

// Only Firebase is faked: the signed-in principal, account linking and account deletion.
// The real create-user handler, signup rules and getOrCreateUser run against the test Postgres.
const fb = vi.hoisted(() => ({ user: undefined as any, deleted: [] as string[] }));
vi.mock("../../lib/server/firebase-server", async importOriginal => ({
  ...(await importOriginal<typeof import("../../lib/server/firebase-server")>()),
  isFirebaseEnabled: () => true,
  getFirebaseUser: async () => fb.user,
  linkFirebaseUser: async () => {},
  firebase: () => ({ auth: () => ({ deleteUser: async (uid: string) => void fb.deleted.push(uid) }) }),
}));

import { api as createUser } from "../../pages/api/fb-auth/create-user";
import { getOrCreateUser } from "../../lib/nextauth.config";
import { isSignupEmailBlocked, shouldRejectSignupEmail } from "../../lib/server/signup-restrictions";

function newFirebaseUser(email: string) {
  return {
    name: "New Person",
    email,
    loginProvider: "firebase/password",
    externalId: `fb-${randomId(8)}`,
    internalId: undefined,
    authType: "firebase",
  };
}

async function signUp(email: string) {
  fb.user = newFirebaseUser(email);
  const result = await (createUser.POST as any).handle({ req: {} as any });
  const profile = await db.prisma().userProfile.findFirst({ where: { externalId: fb.user.externalId } });
  return { result, profile, externalId: fb.user.externalId as string };
}

// getServerEnv re-reads the environment on every call under Vitest, so each test can switch the setting.
function setDisposableLimit(on: boolean) {
  // eslint-disable-next-line no-restricted-properties
  const env = process.env;
  if (on) {
    env.LIMIT_DISPOSABLE_EMAILS = "true";
  } else {
    delete env.LIMIT_DISPOSABLE_EMAILS;
  }
}

afterEach(() => {
  setDisposableLimit(false);
  fb.user = undefined;
  fb.deleted = [];
});

describe("disposable email domains at signup", () => {
  it("refuses a disposable domain, creates no profile and deletes the Firebase account", async () => {
    setDisposableLimit(true);
    for (const email of [`a${randomId(4)}@mailinator.com`, `b${randomId(4)}@mx.mailinator.com`]) {
      const { result, profile, externalId } = await signUp(email);
      expect(result, email).toMatchObject({ ok: false, rejected: "personal-email" });
      expect(profile, email).toBeNull();
      expect(fb.deleted, email).toContain(externalId);
    }
  });

  it("still lets an ordinary company domain sign up", async () => {
    setDisposableLimit(true);
    const { result, profile } = await signUp(`c${randomId(4)}@company-${randomId(6)}.dev`);
    expect(result).toEqual({ ok: true });
    expect(profile).not.toBeNull();
    expect(fb.deleted).toEqual([]);
  });

  it("does nothing while the setting is off", async () => {
    const { result, profile } = await signUp(`d${randomId(4)}@mailinator.com`);
    expect(result).toEqual({ ok: true });
    expect(profile).not.toBeNull();
  });

  it("refuses a disposable domain for other providers too (GitHub through getOrCreateUser)", async () => {
    setDisposableLimit(true);
    const externalId = `gh-${randomId(8)}`;
    await expect(
      getOrCreateUser({ externalId, loginProvider: "github", email: `e${randomId(4)}@mailinator.com` })
    ).rejects.toMatchObject({ responseObject: { code: "personal-email-rejected" } });
    expect(await db.prisma().userProfile.findFirst({ where: { externalId } })).toBeNull();
  });

  it("never rejects a returning user whose profile already exists", async () => {
    const externalId = `gh-${randomId(8)}`;
    const email = `f${randomId(4)}@mailinator.com`;
    const first = await getOrCreateUser({ externalId, loginProvider: "github", email });
    setDisposableLimit(true);
    const again = await getOrCreateUser({ externalId, loginProvider: "github", email });
    expect(again.id).toBe(first.id);
  });

  it("refuses a non-Firebase principal without deleting any Firebase account", async () => {
    setDisposableLimit(true);
    const rejected = await shouldRejectSignupEmail({
      email: `g${randomId(4)}@mailinator.com`,
      loginProvider: "oidc/test-provider",
      externalId: `oidc-subject-${randomId(8)}`,
    });
    expect(rejected).toBe(true);
    expect(fb.deleted).toEqual([]);
  });

  it("does not refuse a returning Firebase user whose profile is stored as firebase/<provider>", async () => {
    setDisposableLimit(true);
    const email = `h${randomId(4)}@mailinator.com`;
    const externalId = `fb-${randomId(8)}`;
    await db
      .prisma()
      .userProfile.create({ data: { email, name: "Returning", externalId, loginProvider: "firebase/password" } });
    fb.user = { ...newFirebaseUser(email), externalId };
    const result = await (createUser.POST as any).handle({ req: {} as any });
    expect(result).toEqual({ ok: true });
    expect(fb.deleted).toEqual([]);
  });

  it("refuses a linked Firebase identity without a profile, but never deletes its account", async () => {
    setDisposableLimit(true);
    const rejected = await shouldRejectSignupEmail({
      email: `i${randomId(4)}@mailinator.com`,
      loginProvider: "firebase/password",
      externalId: `fb-${randomId(8)}`,
      internalId: `restored-${randomId(8)}`,
    });
    expect(rejected).toBe(true);
    expect(fb.deleted).toEqual([]);
  });

  it("the firebase exemption depends on the caller, not on the provider ID", async () => {
    setDisposableLimit(true);
    const email = `j${randomId(4)}@mailinator.com`;
    await expect(
      getOrCreateUser({ externalId: `oidc-${randomId(8)}`, loginProvider: "firebase", email })
    ).rejects.toMatchObject({ responseObject: { code: "personal-email-rejected" } });
    const checked = await getOrCreateUser({
      externalId: `fb-${randomId(8)}`,
      loginProvider: "firebase",
      email,
      signupEmailChecked: true,
    });
    expect(checked.id).toBeTruthy();
  });

  it("the signup precheck refuses disposable domains for any provider", async () => {
    setDisposableLimit(true);
    expect(isSignupEmailBlocked({ email: "x@mailinator.com" })).toBe(true);
    expect(isSignupEmailBlocked({ email: "x@mailinator.com", loginProvider: "firebase/github.com" })).toBe(true);
    expect(isSignupEmailBlocked({ email: "x@company.dev" })).toBe(false);
  });
});
