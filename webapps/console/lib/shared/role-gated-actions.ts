// Which buttons of the console a viewer can use, decided the way the server decides it. The server refuses a mutation
// without `editEntities` and, in a workspace carrying the `readonly` billing flag, refuses it to everyone but a Jitsu admin
// (`verifyAccessWithRole` in lib/api.ts). A button that the server will refuse should not look available.

import type { WorkspaceRoleType } from "../workspace-roles";

/** A workspace locked for unpaid invoices carries the `readonly` feature flag. */
export function isBillingLocked(featuresEnabled: readonly string[] | undefined): boolean {
  return !!featuresEnabled?.includes("readonly");
}

/**
 * A full sync drops every saved cursor before it starts, so the server asks for `editEntities`, and in a locked workspace
 * for a Jitsu admin. An ordinary run and a cancel are not covered by this: they stay available.
 *
 * `userProperties` is the answer of `GET /api/user/properties`, `{ admin }`: the session user the console holds (cookie,
 * OIDC or Firebase) carries no admin flag. While it is loading, or if it failed, the viewer is treated as no admin.
 */
export function canStartFullSync(opts: ViewerAccess): boolean {
  return canEditNow(opts);
}

/** What the console knows of the viewer: the role, the workspace flags and the answer of `GET /api/user/properties`. */
export type ViewerAccess = {
  editEntities: boolean;
  featuresEnabled: readonly string[] | undefined;
  userProperties: { admin?: boolean } | undefined;
  /**
   * False while the role is only a provisional one (the workspace users request is pending or failed). Left out, it means
   * the role is known. A control that needs `editEntities` stays off until then.
   */
  roleResolved?: boolean;
  /** True when the request for the role failed (and is being tried again): the controls stay off, and the reason says so */
  roleLookupFailed?: boolean;
};

/** How long to wait before asking again for the role of the viewer after the request failed, in milliseconds */
export const ROLE_LOOKUP_RETRY_MS = 10_000;

/**
 * When the workspace users request is asked again. The console's queries do not retry or refetch by themselves, and the
 * workspace loader stays mounted while the viewer moves between pages, so a request that failed once would leave the role
 * unresolved (and the controls off) until the page is reloaded. A failed one is asked again; a working one is left alone.
 */
export function roleLookupRefetchInterval(status: "idle" | "loading" | "error" | "success"): number | false {
  return status === "error" ? ROLE_LOOKUP_RETRY_MS : false;
}

/**
 * The role of the viewer in a workspace from the answer of `GET /api/workspace/<id>/users`, and whether that answer is in.
 * Until it is, the role is a provisional `owner` and `resolved` is false: the controls that need `editEntities` wait for it.
 * Once the answer is in, a viewer who is not on the list (a Jitsu admin who has not joined the workspace) keeps the `owner`
 * fallback, as before.
 */
export function workspaceRoleOf(
  users: { role?: string; user?: { id?: string } }[] | undefined,
  userId: string | undefined
): { role: WorkspaceRoleType; resolved: boolean } {
  const found = users?.find(u => u.user?.id === userId);
  return { role: (found?.role || "owner") as WorkspaceRoleType, resolved: users !== undefined };
}

/**
 * Whether the server accepts a call that `verifyAccessWithRole(.., "editEntities")` guards: the role allows it and, in a
 * workspace locked for billing, the viewer is a Jitsu admin.
 */
export function canEditNow(opts: ViewerAccess): boolean {
  return (
    opts.roleResolved !== false &&
    opts.editEntities &&
    (!!opts.userProperties?.admin || !isBillingLocked(opts.featuresEnabled))
  );
}

/**
 * The Slack test notification posts to a URL taken from the request, which the server allows to editors only, and not in a
 * workspace locked for billing (the same `editEntities` check as a full sync).
 */
export function notificationTestAvailable(
  obj: { channel?: string; slackWebhookUrl?: string },
  access: ViewerAccess
): "manual" | false {
  return canEditNow(access) && obj.channel === "slack" && !!obj.slackWebhookUrl ? "manual" : false;
}

/** Why a control that needs `editEntities` is off for a viewer whose role allows it: the workspace is locked for billing. */
export function billingLockReason(access: ViewerAccess): string | undefined {
  return access.roleResolved !== false && access.editEntities && !canEditNow(access)
    ? "The workspace is read-only because of a billing issue. Resolve it on the billing page to edit."
    : undefined;
}

/** Why a control that needs `editEntities` is off for now: the role is not known yet, or the workspace is locked for billing. */
export function disabledControlReason(access: ViewerAccess): string | undefined {
  if (access.roleResolved === false) {
    return access.roleLookupFailed
      ? "Could not check your access to this workspace. Trying again."
      : "Checking your access to this workspace.";
  }
  return billingLockReason(access);
}
