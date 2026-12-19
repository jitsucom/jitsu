import { ApiError } from "../../../lib/shared/errors";
import { assertNotLimitedKey, createRoute } from "../../../lib/api";
import { z } from "zod";
import { db } from "../../../lib/server/db";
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
    if (user.loginProvider !== "credentials") {
      throw new ApiError("Only credentials login is supported", { status: 400 });
    }
    const password = await db.prisma().userPassword.findFirst({ where: { userId: user.internalId } });
    if (!password) {
      throw new ApiError("Password is not set", { status: 400 });
    }
    //If changeAtNextLogin set to true, do not check current password
    if (!password.changeAtNextLogin && !(await verifyPassword(password.hash, body.currentPassword ?? "")).ok) {
      throw new ApiError("Current password is invalid", { status: 400 });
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
