// Shared by init-db.mjs, which refuses to continue, and test-rls.mjs, which
// proves that it does.
import { APP_USER_SQL } from "../src/lib/runtime-role-sql.mjs";

/**
 * Why app_user could get around row-level security, or null when it cannot.
 * @param {{ query: (sql: string) => Promise<{ rows: any[] }> }} db A privileged connection.
 * @returns {Promise<string | null>}
 */
export async function appUserProblem(db) {
  const { rows } = await db.query(APP_USER_SQL);
  if (rows.length === 0) return "the app_user role does not exist";
  const [{ privileged, owned }] = rows;
  if (privileged) {
    return "app_user has extra privileges (superuser, BYPASSRLS, CREATEROLE or membership of another role) that would defeat row-level security; remove them first";
  }
  if (owned.length > 0) {
    return `app_user owns ${owned.join(", ")}, and an owner can switch row-level security off; give these to the privileged role first (ALTER ... OWNER TO)`;
  }
  return null;
}
