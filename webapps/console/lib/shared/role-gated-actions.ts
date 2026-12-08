// Which buttons of the console a viewer can use, decided the way the server decides it. The server refuses a mutation
// without `editEntities` and, in a workspace carrying the `readonly` billing flag, refuses it to everyone but a Jitsu admin
// (`verifyAccessWithRole` in lib/api.ts). A button that the server will refuse should not look available.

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
export function canStartFullSync(opts: {
  editEntities: boolean;
  featuresEnabled: readonly string[] | undefined;
  userProperties: { admin?: boolean } | undefined;
}): boolean {
  return opts.editEntities && (!!opts.userProperties?.admin || !isBillingLocked(opts.featuresEnabled));
}

/** The Slack test notification posts to a URL taken from the request, which the server allows to editors only. */
export function notificationTestAvailable(
  obj: { channel?: string; slackWebhookUrl?: string },
  editEntities: boolean
): "manual" | false {
  return editEntities && obj.channel === "slack" && !!obj.slackWebhookUrl ? "manual" : false;
}
