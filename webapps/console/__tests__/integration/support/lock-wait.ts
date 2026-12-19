import type { PrismaClient } from "@prisma/client";

/**
 * Waits until some backend of this database is blocked on a lock (pg_stat_activity: wait_event_type = 'Lock'), and says whether one was. The race tests hold an
 * uncommitted write on a second connection and need the operation under test to have reached the lock it must wait on before they commit that write: a fixed sleep
 * only guesses, and on a slow machine an operation that has not reached its read yet would pass for the wrong reason. Returns false at the timeout, so a test of a
 * version that never blocks still fails on its own assertion instead of hanging.
 */
export async function waitUntilBlocked(prisma: Pick<PrismaClient, "$queryRaw">, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await prisma.$queryRaw<{ n: bigint }[]>`
      select count(*)::bigint as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()
    `;
    if (Number(rows[0]?.n ?? 0) > 0) {
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
}
