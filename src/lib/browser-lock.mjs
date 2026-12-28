// The one logged-in browser profile: where it lives, how it is launched, and a
// lock around it that holds across processes. Chromium allows a single process
// per profile, and the app, the command-line scripts and a container can all
// want it. Pure ESM, Node built-ins only.
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";

// Loaded this way so that Next's build does not follow these runtime paths: it
// would take them for assets and trace the whole project into every page.
const { mkdir, readFile, readlink, rm, writeFile } = process.getBuiltinModule("node:fs/promises");
const path = process.getBuiltinModule("node:path");
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function resolveDataDir() {
  return process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, "data");
}

export function resolveProfileDir() {
  return path.join(resolveDataDir(), "instacart-profile");
}

export function resolveDiagDir() {
  return path.join(resolveDataDir(), "diag");
}

// The session was captured with this user agent; every launch keeps it.
export const BROWSER_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
// /dev/shm is 64 MB in a default container, which crashes Chromium tabs.
export const BROWSER_ARGS = ["--disable-blink-features=AutomationControlled", "--disable-dev-shm-usage"];

// The lock is an exclusive transaction on an empty SQLite file. SQLite asks the
// operating system for the file lock, and the system lets go of it the moment
// its holder ends, however it ends. So there is never a stale lock to detect or
// remove, and with it no way to remove a live one by mistake.
// It holds between containers and their host as long as they share a kernel and
// a local disk; network file systems are not reliable at this.

/**
 * Who holds each lock inside this process (lock file -> owner). System file
 * locks are per process, so they cannot keep out a second user in the same one.
 * On globalThis because Next can load this module more than once.
 * @type {Map<string, string>}
 */
const holders = (globalThis.__pantryProfileHolders ??= new Map());

/**
 * @param {string} file
 * @returns {import("node:sqlite").DatabaseSync | null} The open transaction, or
 *   null when another process has it.
 */
function takeFileLock(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE;");
    return db;
  } catch (err) {
    db.close();
    const SQLITE_BUSY = 5;
    if ((err.errcode & 0xff) === SQLITE_BUSY || /database is locked/.test(err.message)) return null;
    throw err;
  }
}

/** @param {string | null | undefined} owner */
function profileLocked(owner) {
  const who = owner ? ` by ${owner}` : "";
  return Object.assign(new Error(`The Instacart browser profile is in use${who}. Try again when it finishes.`), {
    code: "PROFILE_LOCKED",
  });
}

/** @param {string} file */
async function readOwner(file) {
  try {
    const { owner } = JSON.parse(await readFile(file, "utf8"));
    return typeof owner === "string" ? owner : null;
  } catch {
    return null;
  }
}

/**
 * After a container is replaced, Chromium refuses the profile because its own
 * lock names the old host. We hold the profile lock here, so it is safe to drop.
 */
async function dropForeignChromiumLock() {
  const dir = resolveProfileDir();
  const target = await readlink(path.join(dir, "SingletonLock")).catch(() => null);
  if (!target || target.replace(/-\d+$/, "") === hostname()) return;
  for (const name of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    await rm(path.join(dir, name), { force: true });
  }
}

/**
 * Run `fn` while holding the browser profile. Throws an error with
 * code "PROFILE_LOCKED" at once when someone else has it.
 *
 * @template T
 * @param {string} owner Shown to whoever finds the profile busy.
 * @param {() => Promise<T> | T} fn
 * @returns {Promise<T>}
 */
export async function withBrowserProfileLock(owner, fn) {
  const dir = resolveDataDir();
  await mkdir(dir, { recursive: true });
  const lockFile = path.join(dir, "browser-lock.sqlite");
  // Tells a person who is holding the lock. It decides nothing, and one left
  // behind by a crash is harmless.
  const infoFile = path.join(dir, "browser.lock.info");

  // Nothing may be awaited between this check and the set.
  if (holders.has(lockFile)) throw profileLocked(holders.get(lockFile));
  holders.set(lockFile, owner);
  try {
    const db = takeFileLock(lockFile);
    if (!db) throw profileLocked(await readOwner(infoFile));
    try {
      const info = { pid: process.pid, owner, startedAt: new Date().toISOString(), host: hostname() };
      await writeFile(infoFile, JSON.stringify(info), { mode: 0o600 }).catch(() => {});
      await dropForeignChromiumLock();
      return await fn();
    } finally {
      await rm(infoFile, { force: true }).catch(() => {});
      try {
        db.exec("ROLLBACK");
      } finally {
        db.close();
      }
    }
  } finally {
    holders.delete(lockFile);
  }
}
