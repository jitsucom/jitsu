/**
 * This api route is used to test error handling. It exists for development and tests only: in production it answers
 * 404 like any unknown route, so nobody can use it to raise a 5xx on demand.
 */

import { NextApiHandler } from "next/types";
import { hidesErrorDetails } from "../../lib/server/error-response";

const handler: NextApiHandler = async (req, res) => {
  if (hidesErrorDetails()) {
    res.status(404).setHeader("Content-type", "application/json").send({ error: "API route not found" });
    return;
  }
  throw new Error("This is an error");
};

export default handler;
