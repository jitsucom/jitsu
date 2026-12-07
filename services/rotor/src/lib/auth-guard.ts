import { getLog } from "juava";
import { getServerEnv } from "../serverEnv";
import { authConfigError } from "./http-auth";

// Imported FIRST by index.ts. Several modules of rotor start work when they are imported (the MongoDB singleton connects when MONGODB_URL is set, the
// repositories fetch when REPOSITORY_BASE_URL is set), so a check inside main() runs after a replica without auth has already started dependency work.
// This module only reads the environment (serverEnv imports nothing but zod), so it can run before all of them: without tokens (and without the explicit
// opt-out) rotor ends here, and the message is the first thing it prints.
const authError = authConfigError(getServerEnv());
if (authError) {
  getLog("rotor").atError().log(authError);
  process.exit(1);
}
