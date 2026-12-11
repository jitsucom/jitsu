import { assertNotLimitedKey, createRoute } from "../../../lib/api";
import { z } from "zod";
import { db } from "../../../lib/server/db";
import { assertTrue } from "juava";
import { hashPassword, verifyPassword } from "../../../lib/server/password";

export default createRoute()
  .POST({
    auth: true,
    body: z.object({
      currentPassword: z.string().optional(),
      newPassword: z.string(),
    }),
  })
  .handler(async ({ user, body }) => {
    assertNotLimitedKey(user);
    assertTrue(user.loginProvider === "credentials", "Only credentials login is supported");
    const password = await db.prisma().userPassword.findFirst({ where: { userId: user.internalId } });
    if (!password) {
      throw new Error("Password is not set");
    }
    //If changeAtNextLogin set to true, do not check current password
    if (!password.changeAtNextLogin && !(await verifyPassword(password.hash, body.currentPassword ?? "")).ok) {
      throw new Error("Current password is invalid");
    }
    await db.prisma().userPassword.update({
      where: { userId: user.internalId },
      data: { hash: await hashPassword(body.newPassword), changeAtNextLogin: false },
    });
    return {
      status: "ok",
    };
  })
  .toNextApiHandler();
