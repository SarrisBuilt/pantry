#!/usr/bin/env node
// Integration test of the tenant isolation, against a real database that
// scripts/init-db.mjs has set up. Needs DATABASE_URL (privileged) and
// APP_DATABASE_URL (app_user). It adds two households of its own and removes
// them at the end; other data is not touched.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";
import { RUNTIME_ROLE_SQL } from "../src/lib/runtime-role-sql.mjs";
import { appUserProblem } from "./db-role-check.mjs";
import { loadEnv } from "./load-env.mjs";

loadEnv(".env.admin", ".env");

const { DATABASE_URL, APP_DATABASE_URL } = process.env;
if (!DATABASE_URL || !APP_DATABASE_URL) {
  console.error("Set DATABASE_URL and APP_DATABASE_URL to run this test.");
  process.exit(1);
}

const TABLES = ["Household", "Member", "Store", "Item", "ItemMapping", "ListRun", "ListRunItem", "CartLink", "Recipe"];
const admin = new pg.Client({ connectionString: DATABASE_URL });
const app = new pg.Client({ connectionString: APP_DATABASE_URL });
/** One row of every table for each of two households. */
const homes = [];

/** Run `fn` as app_user in a transaction that is always rolled back. */
async function scoped(householdId, fn, extra = []) {
  await app.query("BEGIN");
  try {
    if (householdId !== null) await app.query(`SET LOCAL app.household_id = '${householdId}'`);
    for (const sql of extra) await app.query(sql);
    return await fn();
  } finally {
    await app.query("ROLLBACK");
  }
}
const count = async (table, where = "true") => Number((await app.query(`SELECT count(*) FROM public."${table}" WHERE ${where}`)).rows[0].count);
const deniedByRls = (err) => err.code === "42501" && /row-level security/.test(err.message);

/** What household `n` picked for its AI, different in every field. */
const aiPrefsOf = (n) => ({
  enabledSubs: { agy: n === 1, claude: n === 2 }, route: `subscription:${n === 1 ? "agy" : "claude"}`, mode: `home ${n}`,
  models: { "api:openai": { recipe: `model-${n}`, recipeEffort: n === 1 ? "low" : "max" } },
});

async function seedHome(n) {
  const one = async (sql, params) => (await admin.query(`${sql} RETURNING id`, params)).rows[0].id;
  const household = await one(`INSERT INTO public."Household" (name, "ownerEmail", "aiPrefs", "updatedAt") VALUES ($1, 'rls-test@example.com', $2, now())`, [`rls test ${n}`, aiPrefsOf(n)]);
  const home = { household };
  homes.push(home);
  home.member = await one(`INSERT INTO public."Member" ("householdId", email) VALUES ($1, 'rls-test@example.com')`, [household]);
  home.store = await one(`INSERT INTO public."Store" ("householdId", slug, label) VALUES ($1, 'aldi', 'Aldi')`, [household]);
  home.item = await one(`INSERT INTO public."Item" ("householdId", name, "updatedAt") VALUES ($1, 'Milk', now())`, [household]);
  home.mapping = await one(`INSERT INTO public."ItemMapping" ("itemId", "storeId", "externalRef") VALUES ($1, $2, '')`, [home.item, home.store]);
  home.run = await one(`INSERT INTO public."ListRun" ("householdId") VALUES ($1)`, [household]);
  home.runItem = await one(`INSERT INTO public."ListRunItem" ("runId", "itemId", "storeId") VALUES ($1, $2, $3)`, [home.run, home.item, home.store]);
  home.cartLink = await one(`INSERT INTO public."CartLink" ("runId", "storeId", url) VALUES ($1, $2, 'https://www.instacart.com/store/aldi/storefront')`, [home.run, home.store]);
  home.recipe = await one(`INSERT INTO public."Recipe" ("householdId", title, "recipeJson") VALUES ($1, 'Soup', '{}')`, [household]);
  home.idIn = { Household: household, Member: home.member, Store: home.store, Item: home.item, ItemMapping: home.mapping, ListRun: home.run, ListRunItem: home.runItem, CartLink: home.cartLink, Recipe: home.recipe };
}

before(async () => {
  await admin.connect();
  await app.connect();
  await seedHome(1);
  await seedHome(2);
});
after(async () => {
  // Everything else belongs to these two and goes with them.
  for (const h of homes) await admin.query(`DELETE FROM public."Household" WHERE id = $1`, [h.household]);
  await app.end();
  await admin.end();
});

test("the runtime role is restricted, and every table has forced row-level security", async () => {
  const { rows } = await app.query("SELECT rolname, rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = current_user");
  assert.deepEqual(rows, [{ rolname: "app_user", rolsuper: false, rolbypassrls: false, rolcreaterole: false }]);
  const { rows: tables } = await admin.query(
    `SELECT relname, relrowsecurity AND relforcerowsecurity AS on, pg_get_userbyid(relowner) AS owner
       FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname <> '_prisma_migrations'`,
  );
  assert.deepEqual(tables.map((t) => t.relname).sort(), [...TABLES].sort());
  for (const t of tables) {
    assert.equal(t.on, true, `${t.relname} must have forced row-level security`);
    assert.notEqual(t.owner, "app_user");
  }
  await assert.rejects(app.query("SELECT 1 FROM public._prisma_migrations"), { code: "42501" });
});

/** Run `fn` as the privileged role after `setup`, then undo all of it. */
async function rolledBack(setup, fn) {
  await admin.query("BEGIN");
  try {
    for (const sql of setup) await admin.query(sql);
    return await fn();
  } finally {
    await admin.query("ROLLBACK");
  }
}

/**
 * Every way app_user could end up too strong: what setup says about it, and the
 * statements that bring it about. Setup and the app must both refuse each one.
 */
const TOO_STRONG = [
  ["extra privileges", ["ALTER ROLE app_user SUPERUSER"]],
  ["extra privileges", ["ALTER ROLE app_user BYPASSRLS"]],
  ["extra privileges", ["ALTER ROLE app_user CREATEROLE"]],
  ["extra privileges", ["CREATE ROLE rls_probe_role", "GRANT rls_probe_role TO app_user"]],
  ["owns rls_probe_table,", ["CREATE TABLE public.rls_probe_table (id int)", "ALTER TABLE public.rls_probe_table OWNER TO app_user"]],
  ["owns rls_probe_parts,", ["CREATE TABLE public.rls_probe_parts (id int) PARTITION BY RANGE (id)", "ALTER TABLE public.rls_probe_parts OWNER TO app_user"]],
  ["owns rls_probe_view,", ["CREATE VIEW public.rls_probe_view AS SELECT 1 AS id", "ALTER VIEW public.rls_probe_view OWNER TO app_user"]],
  ["owns rls_probe_matview,", ["CREATE MATERIALIZED VIEW public.rls_probe_matview AS SELECT 1 AS id", "ALTER MATERIALIZED VIEW public.rls_probe_matview OWNER TO app_user"]],
  ["owns rls_probe_seq,", ["CREATE SEQUENCE public.rls_probe_seq", "ALTER SEQUENCE public.rls_probe_seq OWNER TO app_user"]],
  ["owns current_household_id(),", ["ALTER FUNCTION public.current_household_id() OWNER TO app_user"]],
  ["owns prevent_used_store_slug_change(),", ["ALTER FUNCTION public.prevent_used_store_slug_change() OWNER TO app_user"]],
  ["owns schema public,", ["ALTER SCHEMA public OWNER TO app_user"]],
  ["owns this database,", ["DO $$ BEGIN EXECUTE format('ALTER DATABASE %I OWNER TO app_user', current_database()); END $$"]],
];

test("setup refuses an app_user that has extra rights or owns anything", async () => {
  assert.equal(await appUserProblem(admin), null);
  for (const [says, setup] of TOO_STRONG) {
    const problem = await rolledBack(setup, () => appUserProblem(admin));
    assert.ok(problem?.includes(says), `${setup.at(-1)}: ${problem}`);
  }
  assert.equal(await appUserProblem(admin), null, "everything above was undone");
});

test("the app's own startup check accepts app_user and nothing stronger", async () => {
  const ask = async (client) => (await client.query(RUNTIME_ROLE_SQL)).rows;
  assert.deepEqual(await ask(app), [{ role: "app_user", restricted: true }]);
  assert.equal((await ask(admin))[0].restricted, false, "the privileged role must be refused");
  for (const [, setup] of TOO_STRONG) {
    const answer = await rolledBack([...setup, "SET LOCAL ROLE app_user"], () => ask(admin));
    assert.deepEqual(answer, [{ role: "app_user", restricted: false }], setup.at(-1));
  }
  assert.deepEqual(await ask(app), [{ role: "app_user", restricted: true }], "everything above was undone");
});

test("without a household scope every table is empty", async () => {
  for (const t of TABLES) assert.equal(await scoped(null, () => count(t)), 0, t);
});

test("a household sees its own rows and none of the other's", async () => {
  const [a, b] = homes;
  await scoped(a.household, async () => {
    for (const t of TABLES) {
      assert.equal(await count(t, `id = ${a.idIn[t]}`), 1, `own ${t}`);
      assert.equal(await count(t, `id = ${b.idIn[t]}`), 0, `foreign ${t}`);
    }
  });
});

test("a household cannot change or delete the other's rows", async () => {
  const [a, b] = homes;
  for (const t of TABLES) {
    const foreign = `id = ${b.idIn[t]}`;
    assert.equal((await scoped(a.household, () => app.query(`UPDATE public."${t}" SET id = id WHERE ${foreign}`))).rowCount, 0, `update ${t}`);
    // Nobody may delete a household through the app at all.
    const del = scoped(a.household, () => app.query(`DELETE FROM public."${t}" WHERE ${foreign}`));
    if (t === "Household") await assert.rejects(del, { code: "42501" });
    else assert.equal((await del).rowCount, 0, `delete ${t}`);
  }
});

test("a household reads and changes its own AI preferences only", async () => {
  const [a, b] = homes;
  const both = [[a.household, b.household]];
  const all = async () => (await app.query(`SELECT "aiPrefs" FROM public."Household" WHERE id = ANY($1)`, both)).rows.map((r) => r.aiPrefs);
  const having = (what) => app.query(`SELECT id FROM public."Household" WHERE "aiPrefs" @> $1`, [what]);
  const save = (household, prefs) => app.query(`UPDATE public."Household" SET "aiPrefs" = $2 WHERE id = $1`, [household, prefs]);
  const changed = { ...aiPrefsOf(1), enabledSubs: { agy: false }, models: { "api:openai": { recipe: "model-1", recipeEffort: "high" } } };
  assert.deepEqual(await scoped(null, all), []);
  await scoped(a.household, async () => {
    assert.deepEqual(await all(), [aiPrefsOf(1)]);
    // Looking for what the other one turned on, or for its effort, finds nothing either.
    assert.equal((await having({ enabledSubs: { claude: true } })).rowCount, 0);
    assert.equal((await having({ models: { "api:openai": { recipeEffort: "max" } } })).rowCount, 0);
    assert.equal((await save(b.household, changed)).rowCount, 0, "the other household's");
    assert.equal((await save(a.household, changed)).rowCount, 1, "its own");
    assert.deepEqual(await all(), [changed]);
  });
  await scoped(b.household, async () => assert.deepEqual(await all(), [aiPrefsOf(2)]));
});

test("two changes of the AI preferences at the same moment are both kept", async () => {
  const [a, b] = homes;
  const second = new pg.Client({ connectionString: APP_DATABASE_URL });
  await second.connect();
  /** The steps of updateAiPrefs in src/lib/ai-prefs.ts. */
  const turnOn = async (client, provider) => {
    await client.query("BEGIN");
    await client.query(`SET LOCAL app.household_id = '${a.household}'`);
    await client.query(`SELECT id FROM public."Household" WHERE id = $1 FOR UPDATE`, [a.household]);
    const { aiPrefs } = (await client.query(`SELECT "aiPrefs" FROM public."Household" WHERE id = $1`, [a.household])).rows[0];
    await new Promise((r) => setTimeout(r, 100));
    await client.query(`UPDATE public."Household" SET "aiPrefs" = $2 WHERE id = $1`, [a.household, { ...aiPrefs, enabledSubs: { ...aiPrefs.enabledSubs, [provider]: true } }]);
    await client.query("COMMIT");
  };
  try {
    await Promise.all([turnOn(app, "claude"), turnOn(second, "codex")]);
    const prefsOf = async (h) => (await admin.query(`SELECT "aiPrefs" FROM public."Household" WHERE id = $1`, [h.household])).rows[0].aiPrefs;
    assert.deepEqual(await prefsOf(a), { ...aiPrefsOf(1), enabledSubs: { agy: true, claude: true, codex: true } });
    assert.deepEqual(await prefsOf(b), aiPrefsOf(2));
    // The lock does not reach across households.
    await scoped(a.household, async () => assert.equal((await app.query(`SELECT id FROM public."Household" WHERE id = $1 FOR UPDATE`, [b.household])).rowCount, 0));
  } finally {
    await second.end();
  }
});

test("rows cannot be created in, or moved to, the other household", async () => {
  const [a, b] = homes;
  const attempts = [
    [`INSERT INTO public."Member" ("householdId", email) VALUES ($1, 'x@example.com')`, [b.household]],
    [`INSERT INTO public."Store" ("householdId", slug, label) VALUES ($1, 'costco', 'Costco')`, [b.household]],
    [`INSERT INTO public."Item" ("householdId", name, "updatedAt") VALUES ($1, 'Eggs', now())`, [b.household]],
    [`INSERT INTO public."ListRun" ("householdId") VALUES ($1)`, [b.household]],
    [`INSERT INTO public."Recipe" ("householdId", title, "recipeJson") VALUES ($1, 'Stew', '{}')`, [b.household]],
    [`UPDATE public."Item" SET "householdId" = $1 WHERE id = $2`, [b.household, a.item]],
    [`UPDATE public."Store" SET "householdId" = $1 WHERE id = $2`, [b.household, a.store]],
  ];
  for (const [sql, params] of attempts) await assert.rejects(scoped(a.household, () => app.query(sql, params)), deniedByRls, sql);
});

test("a child row cannot join two households, whichever parent is foreign", async () => {
  const [a, b] = homes;
  const mapping = `INSERT INTO public."ItemMapping" ("itemId", "storeId", "externalRef") VALUES ($1, $2, '')`;
  const runItem = `INSERT INTO public."ListRunItem" ("runId", "itemId", "storeId") VALUES ($1, $2, $3)`;
  const cartLink = `INSERT INTO public."CartLink" ("runId", "storeId", url) VALUES ($1, $2, '')`;
  const attempts = [
    [mapping, [a.item, b.store]],
    [mapping, [b.item, a.store]],
    [runItem, [b.run, a.item, a.store]],
    [runItem, [a.run, b.item, a.store]],
    [runItem, [a.run, a.item, b.store]],
    [cartLink, [b.run, a.store]],
    [cartLink, [a.run, b.store]],
    [`UPDATE public."ItemMapping" SET "storeId" = $1 WHERE id = $2`, [b.store, a.mapping]],
    [`UPDATE public."Item" SET "favoriteStoreId" = $1 WHERE id = $2`, [b.store, a.item]],
  ];
  for (const [sql, params] of attempts) {
    await assert.rejects(scoped(a.household, () => app.query(sql, params)), deniedByRls, `${sql} ${params}`);
  }
  // The same statements work when every parent is the household's own.
  await scoped(a.household, async () => {
    await app.query(runItem, [a.run, a.item, a.store]);
    await app.query(cartLink, [a.run, a.store]);
    await app.query(`UPDATE public."Item" SET "favoriteStoreId" = $1 WHERE id = $2`, [a.store, a.item]);
  });
});

const NEW_STORE = `INSERT INTO public."Store" ("householdId", slug, label) VALUES ($1, $2, 'Probe') RETURNING id`;
const SET_SLUG = `UPDATE public."Store" SET slug = $1 WHERE id = $2`;
const slugIsFixed = (err) => err.code === "23514" && /cannot change/.test(err.message);

test("the database itself fixes a store's slug once anything uses the store", async () => {
  const [a] = homes;
  const users = {
    ItemMapping: (store) => app.query(`INSERT INTO public."ItemMapping" ("itemId", "storeId", "externalRef") VALUES ($1, $2, '')`, [a.item, store]),
    ListRunItem: (store) => app.query(`INSERT INTO public."ListRunItem" ("runId", "itemId", "storeId") VALUES ($1, $2, $3)`, [a.run, a.item, store]),
    CartLink: (store) => app.query(`INSERT INTO public."CartLink" ("runId", "storeId", url) VALUES ($1, $2, '')`, [a.run, store]),
  };
  const newStore = async () => (await app.query(NEW_STORE, [a.household, "probe"])).rows[0].id;
  await scoped(a.household, async () => {
    const store = await newStore();
    assert.equal((await app.query(SET_SLUG, ["other", store])).rowCount, 1, "an unused store can still be corrected");
  });
  for (const [table, use] of Object.entries(users)) {
    await scoped(a.household, async () => {
      const store = await newStore();
      await use(store);
      // Everything else about a used store stays editable, also in a statement that repeats its slug.
      await app.query(`UPDATE public."Store" SET slug = slug, label = 'Renamed', enabled = false WHERE id = $1`, [store]);
      await assert.rejects(app.query(SET_SLUG, ["other", store]), slugIsFixed, table);
    });
  }
  // The privileged role, which row-level security does not hold back, is held to it too.
  await assert.rejects(rolledBack([], () => admin.query(SET_SLUG, ["other", a.store])), slugIsFixed);
});

test("a slug change waits for a link being saved at the same moment, and is then refused", async () => {
  const [a] = homes;
  const store = (await admin.query(NEW_STORE, [a.household, "probe-race"])).rows[0].id;
  await admin.query("BEGIN");
  let change;
  try {
    await admin.query(`INSERT INTO public."ItemMapping" ("itemId", "storeId", "externalRef") VALUES ($1, $2, '')`, [a.item, store]);
    let settled = false;
    change = scoped(a.household, () => app.query(SET_SLUG, ["other", store])).then(
      () => null,
      (err) => err,
    );
    change.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(settled, false, "the change must wait for the open transaction");
    await admin.query("COMMIT");
  } catch (err) {
    await admin.query("ROLLBACK");
    await change;
    throw err;
  }
  const err = await change;
  assert.ok(err && slugIsFixed(err), `expected a refusal, got ${err}`);
});

test("app.is_owner is not a way out", async () => {
  const [a, b] = homes;
  const claim = ["SET LOCAL app.is_owner = 'on'"];
  for (const t of TABLES) {
    assert.equal(await scoped(null, () => count(t), claim), 0, `${t} without a scope`);
    assert.equal(await scoped(a.household, () => count(t, `id = ${b.idIn[t]}`), claim), 0, `${t} of the other household`);
  }
  await assert.rejects(scoped(null, () => app.query("SET LOCAL ROLE postgres")), (e) => ["42501", "22023"].includes(e.code));
});
