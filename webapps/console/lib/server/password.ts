import { hash, verify } from "@node-rs/argon2";
import type { PrismaClient } from "@prisma/client";
import { checkHash } from "juava";
import { getServerLog } from "./log";

/**
 * JITSU-296: passwords are hashed with argon2id.
 *
 * Only passwords. The token hash of juava (createHash and checkHash: one salted SHA-512 pass) stays for the random tokens that are
 * checked on every request (API keys, CLI keys, MCP tokens, rotor's list): they are long and random, and a hash that costs tens of
 * milliseconds would be paid on every API call. A password is chosen by a person, so it needs a hash that is slow and memory-hard.
 *
 * A stored password is one of two formats, told apart by its shape:
 *   - `$argon2id$v=19$m=...,t=...,p=...$salt$hash` (a PHC string): this module
 *   - `<32 hex salt>.<128 hex sha512>`: the old format of juava, accepted and rewritten after the next successful login
 * Nothing here makes the old format any more: createHash is not imported, only checkHash, to read what is already stored.
 */
const log = getServerLog("password");

// The OWASP minimum for argon2id: 19 MiB of memory, 2 passes, 1 lane. A stored hash with less memory or fewer passes is rewritten on login.
const MEMORY_COST = 19456;
const TIME_COST = 2;
const PARALLELISM = 1;

const ARGON2ID = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$/;
const LEGACY = /^[0-9a-f]{32}\.[0-9a-f]{128}$/;

export async function hashPassword(password: string): Promise<string> {
  // the library's default algorithm is argon2id (its `Algorithm` is a const enum, which this build cannot import); the tests pin the
  // `$argon2id$` prefix of the result
  return hash(password, {
    memoryCost: MEMORY_COST,
    timeCost: TIME_COST,
    parallelism: PARALLELISM,
  });
}

// A hash of a password nobody has, made once. A login for a user or a password that does not exist is checked against it, so it costs
// what a real check costs and the time of the answer does not tell which emails exist.
let dummy: Promise<string> | undefined;
const dummyHash = () => (dummy ??= hashPassword(`not-a-password-${Math.random()}`));

export type PasswordCheck = { ok: boolean; needsRehash: boolean };

/**
 * Checks `password` against what is stored: an argon2id hash, an old salted SHA-512 hash, or nothing / something unusable (refused,
 * after the same work as a real check). `needsRehash` is true for a correct password whose stored hash should be replaced: an old
 * hash, or an argon2id hash made with less memory or fewer passes than now.
 */
export async function verifyPassword(stored: string | null | undefined, password: string): Promise<PasswordCheck> {
  if (typeof stored === "string") {
    const argon = ARGON2ID.exec(stored);
    if (argon) {
      try {
        const ok = await verify(stored, password);
        if (ok) {
          const weaker = Number(argon[1]) < MEMORY_COST || Number(argon[2]) < TIME_COST;
          return { ok, needsRehash: weaker };
        }
        return { ok: false, needsRehash: false };
      } catch {
        // a malformed hash is a refusal, not an error: it fails at once, so it pays the dummy check below
      }
    } else if (LEGACY.test(stored)) {
      if (checkHash(stored, password)) {
        return { ok: true, needsRehash: true };
      }
      // a wrong password for an old hash is as fast as a SHA-512 check: it pays an argon2 check too, or the time of the answer
      // would tell which accounts still have an old hash
    }
  }
  await refuseSlowly(password);
  return { ok: false, needsRehash: false };
}

/** The cost of a real check, for a refusal that would otherwise be fast. */
async function refuseSlowly(password: string): Promise<void> {
  try {
    await verify(await dummyHash(), password);
  } catch {
    // only the time matters
  }
}

/**
 * A login: true when the password is right. A right password on an old or weak hash is also rewritten as argon2id, only if the row still
 * holds the hash that was just checked (a password changed in between is not overwritten). A failure to rewrite is logged and does not
 * fail the login: the old hash still works, and the next login tries again.
 */
export async function checkPasswordAndUpgrade(
  prisma: Pick<PrismaClient, "userPassword">,
  userId: string,
  stored: string | null | undefined,
  password: string
): Promise<boolean> {
  const check = await verifyPassword(stored, password);
  if (check.ok && check.needsRehash) {
    try {
      await prisma.userPassword.updateMany({
        where: { userId, hash: stored as string },
        data: { hash: await hashPassword(password) },
      });
    } catch (e) {
      log.atError().withCause(e).log(`Could not rewrite the password hash of user ${userId} as argon2id`);
    }
  }
  return check.ok;
}
