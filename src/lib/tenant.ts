import "server-only";
import type { Prisma } from "@prisma/client";
import { prismaScoped } from "@/lib/prisma-scoped";
import { RUNTIME_ROLE_SQL } from "@/lib/runtime-role-sql.mjs";

/** The one household this install serves. Sessions and the cron route use it. */
export const DEFAULT_HOUSEHOLD_ID = Number(process.env.HOUSEHOLD_ID || 1);

// Row-level security does nothing for a superuser or a table owner, and the app
// would look perfectly normal while running without it. So the first tenant
// query of the process checks who it is connected as. The answer is kept for
// the life of the process; a failure is not, so fixing the database is enough.
const g = globalThis as typeof globalThis & { __pantryRoleCheck?: Promise<void> };

async function checkRuntimeRole(): Promise<void> {
  const [row] = await prismaScoped.$queryRawUnsafe<{ role: string; restricted: boolean }[]>(RUNTIME_ROLE_SQL);
  if (row?.restricted === true) return;
  throw new Error(
    `Refusing to run: APP_DATABASE_URL connects as "${row?.role ?? "unknown"}", which is not the restricted app_user role ` +
      "(no extra privileges, no other role's membership, owner of nothing). Row-level security would not protect the data. Run npm run db:init and use app_user.",
  );
}

function assertRuntimeRole(): Promise<void> {
  g.__pantryRoleCheck ??= checkRuntimeRole().catch((err) => {
    g.__pantryRoleCheck = undefined;
    throw err;
  });
  return g.__pantryRoleCheck;
}

// Bind the household for ONE transaction with SET LOCAL (it cannot leak across
// pooled connections), then run the caller's queries on the app_user
// connection. The database returns only that household's rows even when a query
// forgets its filter, and returns nothing at all without a scope.
export async function withHouseholdScope<T>(
  householdId: number,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  // SET LOCAL takes no bind parameters. The id comes from a signed session or
  // the server's own configuration, and only a positive integer gets through.
  if (!Number.isSafeInteger(householdId) || householdId <= 0) {
    throw new Error("withHouseholdScope: householdId must be a positive integer");
  }
  await assertRuntimeRole();
  return prismaScoped.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL app.household_id = '${householdId}'`);
    return fn(tx);
  });
}

/** Throws when the database cannot be reached. Reads no tenant data. */
export async function checkDbHealth(): Promise<void> {
  await prismaScoped.$queryRaw`SELECT 1`;
}
