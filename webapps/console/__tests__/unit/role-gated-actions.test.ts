import { describe, expect, it } from "vitest";
import { canStartFullSync, isBillingLocked, notificationTestAvailable } from "../../lib/shared/role-gated-actions";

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

  it("is offered to an editor for a configured Slack channel", () => {
    expect(notificationTestAvailable(slack, true)).toBe("manual");
  });

  it("is not offered to a viewer who cannot edit", () => {
    expect(notificationTestAvailable(slack, false)).toBe(false);
  });

  it("is not offered without a Slack channel and a URL, whatever the role", () => {
    expect(notificationTestAvailable({ channel: "slack" }, true)).toBe(false);
    expect(notificationTestAvailable({ channel: "email", slackWebhookUrl: slack.slackWebhookUrl }, true)).toBe(false);
  });
});
