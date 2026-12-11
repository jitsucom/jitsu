import { getLog, setServerJsonFormat } from "juava";
import { getServerEnv } from "../serverEnv";
import { authConfigError } from "./http-auth";

// Imported FIRST by index.ts. Several modules of rotor start work when they are imported (the MongoDB singleton connects when MONGODB_URL is set, the
// repositories fetch when REPOSITORY_BASE_URL is set), so a check inside main() runs after a replica without auth has already started dependency work.
// This module only reads the environment (serverEnv imports nothing but zod), so it can run before all of them: without tokens (and without the explicit
// opt-out) rotor ends here, and the message is the first thing it prints.
const serverEnv = getServerEnv();
// index.ts reads LOG_FORMAT after its imports, which is too late for this message: a deployment that asked for JSON logs gets the failure as JSON too
setServerJsonFormat(serverEnv.LOG_FORMAT === "json");
const authError = authConfigError(serverEnv);
if (authError) {
  getLog("rotor").atError().log(authError);
  process.exit(1);
}
