// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import { isSessionRevokedError, SESSION_REVOKED } from "../../lib/shared/errors";

// JITSU-297: a browser whose Firebase session was revoked elsewhere (a sign-out on another device, a disabled account) still
// holds a cached ID token. create-session now refuses that token with a 401 that carries SESSION_REVOKED; the client must
// then sign out locally and resolve to "nobody is signed in" (the sign-in page), not reject into an error screen. The real
// useFirebaseSession and resolveUser run; only the Firebase SDK, the HTTP transport and the Jitsu tracker are faked.
const fb = vi.hoisted(() => ({
  rpc: vi.fn(),
  signOut: vi.fn(async () => {}),
  user: undefined as any,
}));
vi.mock("juava", async original => ({ ...(await original<typeof import("juava")>()), rpc: fb.rpc }));
vi.mock("firebase/app", () => ({ getApps: () => [], initializeApp: () => ({}) }));
vi.mock("firebase/auth", () => ({
  getAuth: () => ({ currentUser: fb.user }),
  onAuthStateChanged: (_auth: unknown, onUser: (user: unknown) => void) => {
    queueMicrotask(() => onUser(fb.user));
    return () => {};
  },
  signOut: fb.signOut,
  signInWithCustomToken: vi.fn(),
}));
vi.mock("@jitsu/jitsu-react", () => ({ useJitsu: () => ({ analytics: { identify: vi.fn(), track: vi.fn() } }) }));

const { FirebaseProvider, useFirebaseSession } = await import("../../lib/firebase-client");

const firebaseUser = () => ({
  uid: "uid-1",
  email: "user@example.com",
  emailVerified: true,
  displayName: "User",
  photoURL: null,
  providerData: [{ providerId: "google.com" }],
  getIdToken: async () => "cached-id-token",
  getIdTokenResult: async () => ({
    claims: { internalId: "internal-1" },
    expirationTime: new Date(Date.now() + 3_600_000).toISOString(),
  }),
});

function mount() {
  const appConfig = { auth: { firebasePublic: { apiKey: "k" } } } as any;
  return renderHook(useFirebaseSession, {
    wrapper: ({ children }: any) => React.createElement(FirebaseProvider, { appConfig }, children),
  });
}

const revoked = () =>
  Object.assign(new Error("The Firebase session was revoked, sign in again"), { response: { code: SESSION_REVOKED } });

beforeEach(() => {
  fb.rpc.mockReset();
  fb.signOut.mockClear();
  fb.user = firebaseUser();
});
afterEach(cleanup);

describe("isSessionRevokedError", () => {
  it("recognizes only the error that carries the revoked-session code", () => {
    expect(isSessionRevokedError(revoked())).toBe(true);
    expect(isSessionRevokedError(Object.assign(new Error("x"), { response: { code: "other" } }))).toBe(false);
    expect(isSessionRevokedError(new Error("Error 500"))).toBe(false);
    expect(isSessionRevokedError(undefined)).toBe(false);
  });
});

describe("resolveUser when create-session says the session was revoked", () => {
  it("signs out locally and resolves to nobody, so the sign-in page is shown", async () => {
    fb.rpc.mockImplementation(async (url: string) => {
      if (url === "/api/fb-auth/create-session") throw revoked();
      return {};
    });
    const { result } = mount();
    const resolved = await result.current.resolveUser().user;
    expect(resolved).toBeNull();
    expect(fb.signOut).toHaveBeenCalledTimes(1);
    // Changed from "the server-side sign-out is attempted too": the server has already revoked this session (that is why it
    // answered with the code), and /api/fb-auth/revoke-session revokes EVERY session of the account. A request still in
    // flight with an old token can fail after another tab has signed in fresh; calling it then would revoke that new sign-in.
    expect(fb.rpc.mock.calls.map(call => call[0])).not.toContain("/api/fb-auth/revoke-session");
    // the httpOnly cookie is dropped by the server, which clears it only if it is still dead
    expect(fb.rpc).toHaveBeenCalledWith("/api/fb-auth/clear-dead-session", { method: "POST" });
  });

  it("keeps a different account that signed in meanwhile (another tab) and does not sign it out", async () => {
    // The SDK shares its sign-in between tabs, so currentUser can change while the old account's request is pending.
    // The rejection belongs to the old account only.
    fb.rpc.mockImplementation(async (url: string) => {
      if (url === "/api/fb-auth/create-session") {
        fb.user = { ...firebaseUser(), uid: "uid-2", email: "other@example.com" };
        throw revoked();
      }
      return {};
    });
    const { result } = mount();
    const resolved = await result.current.resolveUser().user;
    expect(resolved).toBeNull();
    expect(fb.signOut).not.toHaveBeenCalled();
    // nor is the cookie touched: it may already be the new account's
    expect(fb.rpc.mock.calls.map(call => call[0])).not.toContain("/api/fb-auth/clear-dead-session");
  });

  it("still signs out when the clearing call fails", async () => {
    fb.rpc.mockImplementation(async (url: string) => {
      if (url === "/api/fb-auth/create-session") throw revoked();
      if (url === "/api/fb-auth/clear-dead-session") throw new Error("Error 500");
      return {};
    });
    const { result } = mount();
    expect(await result.current.resolveUser().user).toBeNull();
    expect(fb.signOut).toHaveBeenCalledTimes(1);
  });

  it("makes no server call but create-session and the cookie clearing when the session is revoked", async () => {
    // What can be pinned here is that nothing else reaches the server, so no call can revoke the sessions of the account
    fb.rpc.mockImplementation(async (url: string) => {
      if (url === "/api/fb-auth/create-session") throw revoked();
      return {};
    });
    const { result } = mount();
    await result.current.resolveUser().user;
    const calls = fb.rpc.mock.calls.map(call => call[0]);
    expect(calls).toEqual(["/api/fb-auth/create-session", "/api/fb-auth/clear-dead-session"]);
  });

  it("still rejects for any other failure, so a real error is not mistaken for a sign-out", async () => {
    fb.rpc.mockImplementation(async (url: string) => {
      if (url === "/api/fb-auth/create-session") throw new Error("Error 500 on POST /api/fb-auth/create-session");
      return {};
    });
    const { result } = mount();
    await expect(result.current.resolveUser().user).rejects.toThrow("Error 500");
    expect(fb.signOut).not.toHaveBeenCalled();
  });

  it("returns the user when the session is fine", async () => {
    fb.rpc.mockResolvedValue({});
    const { result } = mount();
    const resolved = await result.current.resolveUser().user;
    expect(resolved?.status).toBe("authenticated");
    expect(fb.signOut).not.toHaveBeenCalled();
  });
});
