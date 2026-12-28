// Could this role get around row-level security? Asked in two places: by
// scripts/init-db.mjs about app_user before it finishes, and by the app about
// its own connection before the first tenant query (tenant.ts). Both questions
// are built from the same two parts, so they cannot drift apart, and
// scripts/test-rls.mjs puts both to a real database.

/** Rights that ignore the policies, or lead to a role that has them. */
const PRIVILEGED = `(
    r.rolsuper OR r.rolbypassrls OR r.rolcreaterole
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid)
  )`;

// Ownership matters as much as the role's own rights: an owner can switch
// row-level security off again (FORCE does not prevent that), or replace
// current_household_id() with something that names another household. Owning
// the schema or the database allows the same by a detour.
const OWNED = `ARRAY(
    SELECT c.relname::text FROM pg_catalog.pg_class c
     WHERE c.relowner = r.oid AND c.relnamespace = 'public'::regnamespace
       AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    UNION ALL
    SELECT p.proname::text || '()' FROM pg_catalog.pg_proc p
     WHERE p.proowner = r.oid AND p.pronamespace = 'public'::regnamespace
    UNION ALL
    SELECT 'schema public' FROM pg_catalog.pg_namespace n
     WHERE n.nspowner = r.oid AND n.nspname = 'public'
    UNION ALL
    SELECT 'this database' FROM pg_catalog.pg_database d
     WHERE d.datdba = r.oid AND d.datname = current_database()
  )`;

/** About app_user, whoever asks: { privileged, owned }. */
export const APP_USER_SQL = `
  SELECT ${PRIVILEGED} AS privileged, ${OWNED} AS owned
    FROM pg_catalog.pg_roles r
   WHERE r.rolname = 'app_user'`;

/** About the connection itself: { role, restricted }. */
export const RUNTIME_ROLE_SQL = `
  SELECT r.rolname::text AS role,
         r.rolname = 'app_user' AND NOT ${PRIVILEGED} AND cardinality(${OWNED}) = 0 AS restricted
    FROM pg_catalog.pg_roles r
   WHERE r.rolname = current_user`;
