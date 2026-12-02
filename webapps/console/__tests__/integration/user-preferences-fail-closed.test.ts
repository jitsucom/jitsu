import { describe, expect, it } from "vitest";
import { seedWorkspace } from "./support/harness";
import { db } from "../../lib/server/db";
import { getUserPreferenceService } from "../../lib/server/user-preferences";

// The preferences of an account are looked up by its user id. Prisma drops a filter whose value is undefined, so a missing id used to
// turn the lookup into "every account" for a read, and the update of a save into "every account's row". A missing id is an error.
describe("the user preference service without a user id", () => {
  async function twoAccounts() {
    const a = await seedWorkspace();
    const b = await seedWorkspace();
    const prefs = getUserPreferenceService(db.prisma());
    await prefs.savePreference({ userId: a.user.internalId }, { lastUsedWorkspaceId: a.workspace.id });
    await prefs.savePreference({ userId: b.user.internalId }, { lastUsedWorkspaceId: b.workspace.id });
    return { a, b, prefs };
  }

  it("does not read the preferences of any account", async () => {
    const { prefs } = await twoAccounts();
    await expect(prefs.getPreferences({ userId: undefined as any })).rejects.toThrow(/userId/);
    await expect(prefs.getPreferences({ userId: "" })).rejects.toThrow(/userId/);
  });

  it("does not write to the preferences of any account", async () => {
    const { a, b, prefs } = await twoAccounts();
    const rowsBefore = await db.prisma().userPreferences.count();
    await expect(
      prefs.savePreference({ userId: undefined as any }, { lastUsedWorkspaceId: "hijacked" })
    ).rejects.toThrow(/userId/);
    // nothing was created or changed
    expect((await prefs.getPreferences({ userId: a.user.internalId })).lastUsedWorkspaceId).toBe(a.workspace.id);
    expect((await prefs.getPreferences({ userId: b.user.internalId })).lastUsedWorkspaceId).toBe(b.workspace.id);
    expect(await db.prisma().userPreferences.count()).toBe(rowsBefore);
  });

  it("still reads and saves for a given account", async () => {
    const { a, prefs } = await twoAccounts();
    await prefs.savePreference({ userId: a.user.internalId }, { notifications: undefined, extra: "x" });
    expect((await prefs.getPreferences({ userId: a.user.internalId })).extra).toBe("x");
    // and per workspace
    await prefs.savePreference({ userId: a.user.internalId, workspaceId: a.workspace.id }, { extra: "w" });
    expect((await prefs.getPreferences({ userId: a.user.internalId, workspaceId: a.workspace.id })).extra).toBe("w");
    expect((await prefs.getPreferences({ userId: a.user.internalId })).extra).toBe("x");
  });
});
