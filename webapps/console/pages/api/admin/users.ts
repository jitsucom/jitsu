/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument --
 * Pre-existing implicit-`any` debt, exempted when the unsafe-any gate was
 * introduced for pages/api/admin (JITSU-158 action item 3). Fix the `any`
 * flows in this file, then remove this header - do not add new ones. */
import { getUser, verifyAdmin } from "../../../lib/api";
import { z } from "zod";
import { assertDefined, getErrorMessage } from "juava";
import { firebase, isFirebaseEnabled } from "../../../lib/server/firebase-server";
import { SessionUser } from "../../../lib/schema";
import { NextApiRequest, NextApiResponse } from "next";
import { getServerLog } from "../../../lib/server/log";
import { ApiError } from "../../../lib/shared/errors";
import { unexpectedFailure } from "../../../lib/server/error-response";

const log = getServerLog("api/admin/users");

const ResultUser = z.object({
  internalId: z.string().optional(),
  externalId: z.string().optional(),
  email: z.string().optional(),
  created: z.string().optional(),
  name: z.string().optional(),
  userInfo: z.object({}).passthrough().optional(),
});
type ResultUser = z.infer<typeof ResultUser>;

async function check(user: SessionUser) {
  assertDefined(isFirebaseEnabled(), `Admin users-tool works with firebase only`);
  await verifyAdmin(user);
}

function usr(u: any, extended?: boolean) {
  return {
    internalId: u.customClaims?.internalId,
    externalId: u.uid,
    email: u.email,
    name: u.displayName,
    created: new Date(u.metadata.creationTime).toISOString(),
    userInfo: extended ? u : undefined,
  };
}

function isTrueish(v: any) {
  return v === "true" || v === true || v === 1 || v === "1";
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    const user = await getUser(res, req, true);
    if (!user) {
      res.status(401).send({ error: "Authorization Required" });
      return;
    }
    await check(user);
    const { externalId, extended, format } = req.query;
    const users: any[] = [];

    if (externalId) {
      let u;
      try {
        u = await firebase()
          .auth()
          .getUser(externalId as string);
      } catch (e: any) {
        // Firebase rejects for a uid it does not know; it never returns an empty record. Only that is a missing user:
        // any other failure of the SDK is ours and stays a generic 500.
        if (e?.code === "auth/user-not-found") {
          throw new ApiError(`User ${externalId} does not exist`, { status: 404 });
        }
        throw e;
      }
      users.push(usr(u, true));
    } else {
      let nextPageToken: string | undefined = undefined;
      do {
        const usersPage = await firebase().auth().listUsers(1000, nextPageToken);
        nextPageToken = usersPage.pageToken;
        usersPage.users.forEach(u => users.push(usr(u, isTrueish(extended))));
      } while (nextPageToken);
    }

    if (format === "tsv") {
      const lines = users.map(u => [u.internalId, u.externalId, u.email, u.name, u.created].join("\t"));
      const header = ["internalId", "externalId", "email", "name", "created"].join("\t");
      const tsv = [header, ...lines].join("\n");

      res.setHeader("Content-Type", "text/plain");
      res.status(200).send(tsv);
      return tsv;
    }
    res.status(200).send({ users });
  } catch (e) {
    // A refusal (an invalid key is 401, a non-admin is 403) says so; only an unexpected failure is a 500.
    if (e instanceof ApiError && e.status < 500) {
      res.status(e.status).send({ error: e.message });
      return;
    }
    const { reference, body } = unexpectedFailure(getErrorMessage(e));
    log.atError().withCause(e).log(`Error obtaining list of platform users, reference=${reference}`);
    res.status(500).send(body);
  }
}
