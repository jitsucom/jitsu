import { PrismaClient } from "@prisma/client";
import merge from "lodash/merge";
import { z } from "zod";

export const UserNotificationsPreferences = z.object({
  batches: z.boolean().default(true),
  syncs: z.boolean().default(true),
  dead: z.boolean().default(true),
  account: z.boolean().default(true),
  summarizeBatchNotificationsByTable: z.boolean().default(true),
  recurringAlertsPeriodHours: z.coerce.number().max(720).min(0).default(168),
  subscriptionCode: z.string().optional(),
});

export type UserNotificationsPreferences = z.infer<typeof UserNotificationsPreferences>;

export const DefaultUserNotificationsPreferences: UserNotificationsPreferences = {
  batches: true,
  syncs: true,
  dead: true,
  account: true,
  summarizeBatchNotificationsByTable: true,
  recurringAlertsPeriodHours: 168,
};

export type PreferencesObj = {
  lastUsedWorkspaceId?: string;
  notifications?: UserNotificationsPreferences;
  [key: string]: any;
};

export type PreferenceOpts = {
  userId: string;
  workspaceId?: string;
};
export type UserPreferencesService = {
  getPreferences: (opts: PreferenceOpts) => Promise<PreferencesObj>;
  savePreference: (opts: PreferenceOpts, obj: Partial<PreferencesObj>) => Promise<PreferencesObj>;
};

// Prisma drops a filter whose value is undefined, so a lookup or an update without a user id would not be "no account" but "every
// account": a read would merge the preferences of all of them, and a save would write the first account's values over every row.
// A missing id (an account that is not linked yet has none) is an error, before any query.
function requireUserId(userId: string | undefined | null): string {
  if (!userId) {
    throw new Error("userId is required to read or save user preferences");
  }
  return userId;
}

export function getUserPreferenceService(prisma: PrismaClient): UserPreferencesService {
  return {
    getPreferences: async ({ userId: id, workspaceId }) => {
      const userId = requireUserId(id);
      const allPreferences = await prisma.userPreferences.findMany({
        where: {
          userId,
          workspaceId: workspaceId ?? null,
        },
      });
      return merge({}, ...allPreferences.map(p => p.preferences));
    },
    savePreference: async ({ userId: id, workspaceId }, obj) => {
      const userId = requireUserId(id);
      const currentPreferences = await prisma.userPreferences.findMany({
        where: {
          userId,
          workspaceId: workspaceId ?? null,
        },
      });
      if (currentPreferences.length === 0) {
        await prisma.userPreferences.create({
          data: {
            userId,
            workspaceId: workspaceId ?? null,
            preferences: obj,
          },
        });
        return obj;
      } else {
        const newValue = merge(currentPreferences[0].preferences, obj);
        await prisma.userPreferences.updateMany({
          where: {
            userId,
            workspaceId: workspaceId ?? null,
          },
          data: {
            preferences: newValue,
          },
        });
        return newValue;
      }
    },
  };
}
