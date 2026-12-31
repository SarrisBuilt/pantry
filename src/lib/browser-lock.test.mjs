import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, lstatSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { resolveDataDir, resolveDiagDir, resolveProfileDir, withBrowserProfileLock } from "./browser-lock.mjs";

let dir;
let info;
let log;
let children;
const saved = process.env.DATA_DIR;
beforeEach(() => {
  dir = path.join(mkdtempSync(path.join(tmpdir(), "pantry-lock-")), "data");
  info = path.join(dir, "browser.lock.info");
  log = path.join(path.dirname(dir), "log");
  writeFileSync(log, "");
  process.env.DATA_DIR = dir;
  children = [];
});
afterEach(async () => {
  for (const c of children) {
    if (c.exitCode !== null || c.signalCode !== null) continue;
    c.kill("SIGKILL");
    await once(c, "exit");
  }
  rmSync(path.dirname(dir), { recursive: true, force: true, maxRetries: 10 });
  if (saved === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = saved;
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const events = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => l.split(" "));
const until = async (condition, what) => {
  for (let i = 0; i < 1000; i++) {
    if (condition()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${what}: ${JSON.stringify(events())}`);
};

// A separate Node process. "hold" takes the lock and keeps it until it is
// killed. "race" keeps asking until it gets in once; a marker file that only one
// process can create at a time shows whether two were ever inside together.
const CHILD = `
  import { appendFileSync, closeSync, openSync, unlinkSync } from "node:fs";
  const { LOCK_MODULE, LOG, ID, ROLE } = process.env;
  const { withBrowserProfileLock } = await import(LOCK_MODULE);
  const say = (what) => appendFileSync(LOG, what + " " + ID + "\\n");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  say("ready");
  for (let inside = false; !inside; ) {
    try {
      await withBrowserProfileLock(ID, async () => {
        inside = true;
        if (ROLE === "hold") { say("held"); await sleep(1e8); }
        try { closeSync(openSync(LOG + ".marker", "wx")); } catch { say("OVERLAP"); }
        say("enter");
        await sleep(30);
        say("leave");
        unlinkSync(LOG + ".marker");
      });
    } catch (err) {
      if (err.code !== "PROFILE_LOCKED") throw err;
      await sleep(1);
    }
  }
`;
const start = (role, id) => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD], {
    env: { ...process.env, LOCK_MODULE: new URL("./browser-lock.mjs", import.meta.url).href, LOG: log, ID: id, ROLE: role },
    stdio: ["ignore", "ignore", "inherit"],
  });
  children.push(child);
  return child;
};

test("paths follow DATA_DIR, and default to ./data in the project", () => {
  assert.equal(resolveProfileDir(), path.join(dir, "instacart-profile"));
  assert.equal(resolveDiagDir(), path.join(dir, "diag"));
  delete process.env.DATA_DIR;
  assert.equal(resolveDataDir(), path.resolve(import.meta.dirname, "../../data"));
});

test("creates the folder, says who holds it while running, returns the value, releases", async () => {
  for (let i = 0; i < 2; i++) {
    const value = await withBrowserProfileLock("one", async () => {
      const { pid, owner, startedAt, host } = JSON.parse(readFileSync(info, "utf8"));
      assert.deepEqual([pid, owner, host], [process.pid, "one", hostname()]);
      assert.ok(Date.parse(startedAt));
      return 42;
    });
    assert.equal(value, 42);
    assert.deepEqual(readdirSync(dir), ["browser-lock.sqlite"]);
  }
});

test("releases when the work throws", async () => {
  await assert.rejects(withBrowserProfileLock("one", () => Promise.reject(new Error("boom"))), /boom/);
  assert.equal(await withBrowserProfileLock("two", () => "ran"), "ran");
});

test("a second user in the same process is refused, also through a second copy of the module", async () => {
  const copy = await import("./browser-lock.mjs?copy");
  await withBrowserProfileLock("filling the aldi cart", async () => {
    for (const lock of [withBrowserProfileLock, copy.withBrowserProfileLock]) {
      await assert.rejects(lock("two", () => assert.fail("must not run")), (e) => e.code === "PROFILE_LOCKED" && /in use by filling the aldi cart/.test(e.message));
    }
    assert.equal(existsSync(info), true, "a refused attempt must not disturb the holder");
  });
});

test("of many started at once in one process, exactly one gets in", async () => {
  let inside = 0;
  let most = 0;
  const work = async () => {
    most = Math.max(most, ++inside);
    await sleep(50);
    inside--;
  };
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => withBrowserProfileLock("racer", work)));
  assert.equal(most, 1);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(results.every((r) => r.status === "fulfilled" || r.reason.code === "PROFILE_LOCKED"));
});

test("what a crash leaves behind blocks nobody", async () => {
  mkdirSync(dir, { recursive: true });
  for (const left of [JSON.stringify({ pid: process.pid, owner: "crashed", host: hostname() }), "{ half a"]) {
    writeFileSync(info, left);
    assert.equal(await withBrowserProfileLock("me", () => "ran"), "ran");
  }
});

test("another process keeps us out for as long as it lives, and not a moment longer", async () => {
  const holder = start("hold", "the-import");
  await until(() => events().some(([what]) => what === "held"), "the holder");
  await until(() => existsSync(info), "its name");
  await assert.rejects(withBrowserProfileLock("me", () => assert.fail("must not run")), (e) => e.code === "PROFILE_LOCKED" && /in use by the-import/.test(e.message));
  writeFileSync(info, "not json");
  await assert.rejects(withBrowserProfileLock("me", () => assert.fail("must not run")), { code: "PROFILE_LOCKED" });
  holder.kill("SIGKILL");
  await once(holder, "exit");
  assert.equal(await withBrowserProfileLock("me", () => "ran"), "ran");
});

test("when a holder is killed under contention, the waiting processes still enter one at a time", async () => {
  const RACERS = 5;
  for (let round = 0; round < 3; round++) {
    writeFileSync(log, "");
    const holder = start("hold", "holder");
    await until(() => events().some(([what]) => what === "held"), "the holder");
    const racers = Array.from({ length: RACERS }, (_, i) => start("race", `racer-${i}`));
    const finished = racers.map((r) => once(r, "exit"));
    await until(() => events().filter(([what]) => what === "ready").length === RACERS + 1, "the racers");
    await sleep(150); // everyone is asking by now
    assert.equal(events().some(([what]) => what === "enter"), false, "nobody may enter while the holder lives");

    holder.kill("SIGKILL");
    assert.deepEqual((await Promise.all(finished)).map(([code]) => code), Array(RACERS).fill(0));

    const seen = events().filter(([what]) => what !== "ready" && what !== "held");
    assert.equal(seen.length, RACERS * 2, JSON.stringify(seen));
    for (let i = 0; i < seen.length; i += 2) {
      assert.deepEqual([seen[i][0], seen[i + 1][0]], ["enter", "leave"]);
      assert.equal(seen[i][1], seen[i + 1][1], "nobody enters before the last one has left");
    }
    assert.equal(new Set(seen.map(([, id]) => id)).size, RACERS);
  }
});

// Chromium has no such link on Windows.
test("Chromium's own lock is dropped only when another host left it", { skip: process.platform === "win32" }, async () => {
  const single = path.join(resolveProfileDir(), "SingletonLock");
  const present = () => lstatSync(single, { throwIfNoEntry: false }) !== undefined;
  mkdirSync(resolveProfileDir(), { recursive: true });
  symlinkSync(`${hostname()}-1`, single);
  await withBrowserProfileLock("me", () => {});
  assert.equal(present(), true);
  rmSync(single);
  symlinkSync("old-container-1", single);
  await withBrowserProfileLock("me", () => {});
  assert.equal(present(), false);
});
