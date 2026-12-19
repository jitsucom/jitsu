import { afterEach, describe, expect, it, vi } from "vitest";
import {
  billingLockReason,
  canEditNow,
  canStartFullSync,
  disabledControlReason,
  isBillingLocked,
  notificationTestAvailable,
  ROLE_LOOKUP_RETRY_MS,
  roleLookupRefetchInterval,
  workspaceRoleOf,
} from "../../lib/shared/role-gated-actions";

// JITSU-287: a full sync and the Slack test now need `editEntities`, and a full sync is also refused in a workspace locked
// for billing. The buttons for them have to follow, or they look available and then fail with a 403.

describe("the billing lock", () => {
  it("is on only when the workspace carries the readonly flag", () => {
    expect(isBillingLocked(["readonly"])).toBe(true);
    expect(isBillingLocked(["syncs", "readonly"])).toBe(true);
    expect(isBillingLocked(["syncs"])).toBe(false);
    expect(isBillingLocked([])).toBe(false);
    expect(isBillingLocked(undefined)).toBe(false);
  });
});

// `GET /api/user/properties` answers `{ admin: boolean }`. It is where the console learns that the viewer is a Jitsu admin: the
// session user (cookie, OIDC, Firebase) carries no such field.
describe("the Full Sync action", () => {
  const editor = { editEntities: true, featuresEnabled: ["syncs"] };

  it("is available to an editor in a workspace that is not locked", () => {
    expect(canStartFullSync({ ...editor, userProperties: { admin: false } })).toBe(true);
  });

  it("is available while the user properties are still loading, in a workspace that is not locked", () => {
    expect(canStartFullSync({ ...editor, userProperties: undefined })).toBe(true);
  });

  it("is not available without editEntities", () => {
    expect(canStartFullSync({ ...editor, editEntities: false, userProperties: { admin: false } })).toBe(false);
  });

  it("is not available to an editor in a workspace locked for billing", () => {
    expect(
      canStartFullSync({ editEntities: true, featuresEnabled: ["syncs", "readonly"], userProperties: { admin: false } })
    ).toBe(false);
  });

  it("is not available in a locked workspace while the user properties are loading or failed", () => {
    expect(canStartFullSync({ editEntities: true, featuresEnabled: ["readonly"], userProperties: undefined })).toBe(
      false
    );
  });

  it("stays available to a Jitsu admin in a locked workspace, as it does on the server", () => {
    expect(
      canStartFullSync({ editEntities: true, featuresEnabled: ["readonly"], userProperties: { admin: true } })
    ).toBe(true);
  });

  it("is not available without editEntities, admin or not", () => {
    expect(
      canStartFullSync({ editEntities: false, featuresEnabled: ["readonly"], userProperties: { admin: true } })
    ).toBe(false);
  });
});

describe("the Slack test notification", () => {
  const slack = { channel: "slack", slackWebhookUrl: "https://hooks.slack.com/services/T0/B0/x" };

  const editor = { editEntities: true, featuresEnabled: ["syncs"], userProperties: { admin: false } };

  it("is offered to an editor for a configured Slack channel", () => {
    expect(notificationTestAvailable(slack, editor)).toBe("manual");
  });

  it("is not offered to a viewer who cannot edit", () => {
    expect(notificationTestAvailable(slack, { ...editor, editEntities: false })).toBe(false);
  });

  it("is not offered without a Slack channel and a URL, whatever the role", () => {
    expect(notificationTestAvailable({ channel: "slack" }, editor)).toBe(false);
    expect(notificationTestAvailable({ channel: "email", slackWebhookUrl: slack.slackWebhookUrl }, editor)).toBe(false);
  });

  // The endpoint calls `verifyAccessWithRole(.., "editEntities")`, which also refuses in a workspace locked for billing.
  it("is not offered to an editor in a workspace locked for billing", () => {
    expect(notificationTestAvailable(slack, { ...editor, featuresEnabled: ["syncs", "readonly"] })).toBe(false);
    expect(
      notificationTestAvailable(slack, { ...editor, featuresEnabled: ["readonly"], userProperties: undefined })
    ).toBe(false);
  });

  it("stays offered to a Jitsu admin in a locked workspace, as on the server", () => {
    expect(
      notificationTestAvailable(slack, { ...editor, featuresEnabled: ["readonly"], userProperties: { admin: true } })
    ).toBe("manual");
  });
});

// The Test Connection button of the source editor and the Slack test are refused by the same rule as a full sync.
describe("an action that needs editEntities now", () => {
  it("follows the role and the billing lock, with the admin exception", () => {
    const base = { editEntities: true, featuresEnabled: ["syncs"], userProperties: { admin: false } };
    expect(canEditNow(base)).toBe(true);
    expect(canEditNow({ ...base, editEntities: false })).toBe(false);
    expect(canEditNow({ ...base, featuresEnabled: ["readonly"] })).toBe(false);
    expect(canEditNow({ ...base, featuresEnabled: ["readonly"], userProperties: { admin: true } })).toBe(true);
    expect(
      canEditNow({ ...base, editEntities: false, featuresEnabled: ["readonly"], userProperties: { admin: true } })
    ).toBe(false);
  });
});

// A control that is off only because of the billing lock says so, instead of looking broken.
describe("the reason a control is off in a locked workspace", () => {
  const base = { editEntities: true, featuresEnabled: ["readonly"], userProperties: { admin: false } };

  it("names the billing lock for an editor in a locked workspace", () => {
    expect(billingLockReason(base) ?? "").toMatch(/read-only .*billing/i);
  });

  it("says nothing when the viewer can edit, is an admin, or is not allowed by role anyway", () => {
    expect(billingLockReason({ ...base, featuresEnabled: ["syncs"] })).toBeUndefined();
    expect(billingLockReason({ ...base, userProperties: { admin: true } })).toBeUndefined();
    expect(billingLockReason({ ...base, editEntities: false })).toBeUndefined();
  });
});

// The console holds a provisional `owner` role while the workspace users request is pending or has failed (WorkspaceLoader in
// pages/_app.tsx). A control that needs editEntities must not take that role for the real one.
describe("the role before and after the workspace users answer", () => {
  const users = [
    { role: "analyst", user: { id: "u-analyst" } },
    { role: "editor", user: { id: "u-editor" } },
  ];

  it("is a provisional owner, not resolved, while the answer is pending or failed", () => {
    expect(workspaceRoleOf(undefined, "u-analyst")).toEqual({ role: "owner", resolved: false });
  });

  it("is the role on the list once the answer is in", () => {
    expect(workspaceRoleOf(users, "u-analyst")).toEqual({ role: "analyst", resolved: true });
    expect(workspaceRoleOf(users, "u-editor")).toEqual({ role: "editor", resolved: true });
  });

  it("keeps the owner fallback for a viewer who is not on the list (a Jitsu admin who has not joined), once the answer is in", () => {
    expect(workspaceRoleOf(users, "u-admin")).toEqual({ role: "owner", resolved: true });
    expect(workspaceRoleOf([], "u-admin")).toEqual({ role: "owner", resolved: true });
  });
});

describe("a control that needs editEntities while the role is not resolved", () => {
  const provisionalOwner = { editEntities: true, featuresEnabled: ["syncs"], userProperties: { admin: false } };

  it("is off for the provisional owner, and on once the role is resolved", () => {
    expect(canEditNow({ ...provisionalOwner, roleResolved: false })).toBe(false);
    expect(canEditNow({ ...provisionalOwner, roleResolved: true })).toBe(true);
    expect(canEditNow(provisionalOwner)).toBe(true);
  });

  it("is off for the Full Sync action and the Slack test too, and a Jitsu admin does not get past it either", () => {
    expect(canStartFullSync({ ...provisionalOwner, roleResolved: false })).toBe(false);
    expect(
      notificationTestAvailable(
        { channel: "slack", slackWebhookUrl: "https://hooks.example/x" },
        { ...provisionalOwner, roleResolved: false }
      )
    ).toBe(false);
    expect(canEditNow({ ...provisionalOwner, userProperties: { admin: true }, roleResolved: false })).toBe(false);
  });

  it("says why it is off: the access is being checked, not a billing problem", () => {
    expect(disabledControlReason({ ...provisionalOwner, roleResolved: false })).toMatch(/Checking your access/);
    expect(
      billingLockReason({ ...provisionalOwner, featuresEnabled: ["readonly"], roleResolved: false })
    ).toBeUndefined();
    expect(disabledControlReason({ ...provisionalOwner, featuresEnabled: ["readonly"], roleResolved: true })).toMatch(
      /billing/
    );
    expect(disabledControlReason({ ...provisionalOwner, roleResolved: true })).toBeUndefined();
  });
});

// JITSU-287: the workspace loader stays mounted while the viewer moves between pages, and the console's queries never ask
// again by themselves. A failed request for the role left the controls that wait for it off until the page was reloaded,
// with the reason "Checking your access" the whole time.
describe("a failed request for the role of the viewer", () => {
  const owner = { editEntities: true, featuresEnabled: ["syncs"], userProperties: { admin: false } };

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  // In a browser, as the console runs: the query library schedules no interval when it believes it runs on a server (it checks
  // `window` once, when it is loaded), so it is loaded after the stub
  async function loadQueryLibrary() {
    vi.stubGlobal("window", globalThis);
    vi.resetModules();
    return await import("@tanstack/react-query");
  }

  it("says that the check failed and is tried again, not that it is going on", () => {
    expect(disabledControlReason({ ...owner, roleResolved: false, roleLookupFailed: true })).toMatch(
      /Could not check your access.*again/
    );
    expect(disabledControlReason({ ...owner, roleResolved: false })).toMatch(/Checking your access/);
  });

  it("keeps the controls off while it is failing, and lets a resolved role through", () => {
    expect(canEditNow({ ...owner, roleResolved: false, roleLookupFailed: true })).toBe(false);
    expect(canStartFullSync({ ...owner, roleResolved: false, roleLookupFailed: true })).toBe(false);
    expect(disabledControlReason({ ...owner, roleResolved: true, roleLookupFailed: true })).toBeUndefined();
  });

  it("is asked again only after a failure", () => {
    expect(roleLookupRefetchInterval("error")).toBe(ROLE_LOOKUP_RETRY_MS);
    expect(roleLookupRefetchInterval("success")).toBe(false);
    expect(roleLookupRefetchInterval("loading")).toBe(false);
    expect(roleLookupRefetchInterval("idle")).toBe(false);
  });

  it("recovers with the console's query defaults once the endpoint is back, and the role resolves", async () => {
    vi.useFakeTimers();
    const { QueryClient, QueryObserver } = await loadQueryLibrary();
    // the defaults of the console (pages/_app.tsx): nothing retries or refetches by itself
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, cacheTime: 0, staleTime: 0, refetchOnWindowFocus: false, refetchOnMount: false },
      },
    });
    let calls = 0;
    const observer = new QueryObserver<{ role?: string; user?: { id?: string } }[], Error>(client, {
      queryKey: ["workspace-users", "ws1"],
      queryFn: async () => {
        calls++;
        if (calls === 1) {
          throw new Error("500");
        }
        return [{ role: "analyst", user: { id: "u1" } }];
      },
      refetchInterval: (_data, query) => roleLookupRefetchInterval(query.state.status),
    });
    const unsubscribe = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().isError).toBe(true);
    expect(workspaceRoleOf(observer.getCurrentResult().data, "u1").resolved).toBe(false);

    await vi.advanceTimersByTimeAsync(ROLE_LOOKUP_RETRY_MS + 100);
    const answer = observer.getCurrentResult();
    expect(answer.isSuccess).toBe(true);
    expect(workspaceRoleOf(answer.data, "u1")).toEqual({ role: "analyst", resolved: true });
    expect(calls).toBe(2);

    // a working request is not asked again
    await vi.advanceTimersByTimeAsync(ROLE_LOOKUP_RETRY_MS * 3);
    expect(calls).toBe(2);
    unsubscribe();
  });

  it("without the retry, the same failed request stays failed (the defaults do not ask again)", async () => {
    vi.useFakeTimers();
    const { QueryClient, QueryObserver } = await loadQueryLibrary();
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, cacheTime: 0, staleTime: 0, refetchOnWindowFocus: false, refetchOnMount: false },
      },
    });
    let calls = 0;
    const observer = new QueryObserver(client, {
      queryKey: ["workspace-users", "ws2"],
      queryFn: async () => {
        calls++;
        throw new Error("500");
      },
    });
    const unsubscribe = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(ROLE_LOOKUP_RETRY_MS * 3);
    expect(observer.getCurrentResult().isError).toBe(true);
    expect(calls).toBe(1);
    unsubscribe();
  });
});
