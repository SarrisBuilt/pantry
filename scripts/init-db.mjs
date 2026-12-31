#!/usr/bin/env node
// Database setup: migrations, the app_user role, row-level security and the
// first household. Safe to run again, and needed after every upgrade.
//
// The privileged DATABASE_URL is used here and by the RLS test, nowhere else. A
// local install keeps it in .env.admin; the app runs as app_user through
// APP_DATABASE_URL and never loads that file.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { appUserProblem } from "./db-role-check.mjs";
import { loadEnv, ROOT } from "./load-env.mjs";

loadEnv(".env.admin", ".env");

function fail(message) {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

const adminUrl = process.env.DATABASE_URL;
if (!adminUrl) fail("DATABASE_URL is not set. Copy .env.admin.example to .env.admin and enter the privileged database login there.");

/** The password app_user gets. Never printed. */
function appPassword() {
  let fromUrl = null;
  if (process.env.APP_DATABASE_URL) {
    let url;
    try {
      url = new URL(process.env.APP_DATABASE_URL);
    } catch {
      fail("APP_DATABASE_URL is not a valid URL.");
    }
    if (url.username !== "app_user") fail("APP_DATABASE_URL must connect as app_user, the restricted role.");
    fromUrl = decodeURIComponent(url.password);
  }
  const password = process.env.APP_DB_PASSWORD || fromUrl;
  if (!password || password.includes("CHANGE_ME")) {
    fail("Set APP_DB_PASSWORD to a password of your own (for example: openssl rand -hex 24).");
  }
  // It is placed inside a connection URL as is, so only URL-safe characters.
  if (!/^[A-Za-z0-9._~-]{12,128}$/.test(password)) {
    fail("APP_DB_PASSWORD must be 12 to 128 characters, using only letters, digits and . _ ~ -");
  }
  if (fromUrl !== null && fromUrl !== password) {
    fail("APP_DB_PASSWORD and the password inside APP_DATABASE_URL are different. Make them the same.");
  }
  return password;
}

const householdId = Number(process.env.HOUSEHOLD_ID || 1);
if (!Number.isSafeInteger(householdId) || householdId <= 0) fail("HOUSEHOLD_ID must be a positive whole number.");
const password = appPassword();

console.log("Applying migrations...");
// Not through npx, which on Windows is a script that only a shell can start.
const prisma = createRequire(import.meta.url).resolve("prisma/build/index.js");
const migrate = spawnSync(process.execPath, [prisma, "migrate", "deploy"], { cwd: ROOT, stdio: "inherit" });
if (migrate.status !== 0) fail("Migrations failed; nothing else was changed.");

const db = new pg.Client({ connectionString: adminUrl });
await db.connect();
try {
  await db.query("BEGIN");

  // CREATE and ALTER ROLE take no bind parameters. The password is limited to
  // URL-safe characters above and quoted by the driver here.
  const { rowCount } = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'app_user'");
  await db.query(`${rowCount ? "ALTER" : "CREATE"} ROLE app_user LOGIN PASSWORD ${pg.escapeLiteral(password)}`);
  const problem = await appUserProblem(db);
  if (problem) throw new Error(problem);

  await db.query(await readFile(path.join(ROOT, "prisma", "rls.sql"), "utf8"));

  // The scope is needed when DATABASE_URL owns the tables without being a
  // superuser: FORCE ROW LEVEL SECURITY then applies to it too.
  await db.query("SELECT set_config('app.household_id', $1, true)", [String(householdId)]);
  const name = process.env.SEED_HOUSEHOLD_NAME || "My Household";
  const email = process.env.SEED_OWNER_EMAIL || "owner@example.com";
  const made = await db.query(
    `INSERT INTO public."Household" (id, name, "ownerEmail", "updatedAt") VALUES ($1, $2, $3, now())
     ON CONFLICT (id) DO NOTHING`,
    [householdId, name, email],
  );
  if (made.rowCount) {
    await db.query(
      `INSERT INTO public."Member" ("householdId", email, role) VALUES ($1, $2, 'OWNER')
       ON CONFLICT ("householdId", email) DO NOTHING`,
      [householdId, email],
    );
    // The id was given by hand, so move the counter past it.
    await db.query(`SELECT setval('public."Household_id_seq"', GREATEST($1, (SELECT last_value FROM public."Household_id_seq")))`, [householdId]);
  }
  await db.query("COMMIT");
  console.log(made.rowCount ? `Created household #${householdId}.` : `Household #${householdId} already exists; left as it is.`);
  console.log("Database is ready.");
} catch (err) {
  await db.query("ROLLBACK").catch(() => {});
  console.error(`\n  Database setup failed: ${err.message}\n`);
  process.exitCode = 1;
} finally {
  await db.end();
}
