// The subscription CLIs against stand-ins: no real CLI, no account, no bill.
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { generateStructuredJson, toProviderJsonSchema } from "./ai.ts";
import {
  assertNoAncestorLinks, CliError, childEnv, cleanDeadJobDirs, isInsideCanonical, killGroup, resolveCommand, runCli, sameCanonicalPath, system32,
  withJobDir,
} from "./cli-exec.ts";
import { buildHook, cliMessage, forgetIsolationChecks, homeOf, proveGate, readSignInFile, type CliProvider } from "./cli-providers.ts";
import { endIdleHelper, JOB_SOURCE, JobError, quoteArg, recoverJobs, startJob, type Box } from "./windows-jobs.ts";
import { BASE_ENV, cliStub, jobDirs, makeTempDir, npmShim, PRIVATE, removeTempDir, usage, WINDOWS } from "./test-cli-stubs.mjs";

/* eslint-disable @typescript-eslint/no-explicit-any */
const WHO: CliProvider[] = ["agy", "claude", "codex"];
const SECRETS = Object.fromEntries(
  ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "AI_API_KEY", "CODEX_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "AUTH_SECRET", "APP_DATABASE_URL", "XDG_SECRET_KEY"]
    .map((k) => [k, `not-real-${k}`]),
);
const Answer = z.object({ ok: z.boolean(), n: z.number().max(5) });
const ANSWER = { ok: true, n: 1 };

const saved = { ...process.env };
const realFetch = globalThis.fetch;
const logged: string[] = [];
const realError = console.error;
let fetched = 0;
beforeEach(() => {
  logged.length = 0;
  fetched = 0;
  console.error = (...args) => void logged.push(args.join(" "));
  globalThis.fetch = (async () => { fetched++; throw new Error("no HTTP here"); }) as typeof fetch;
});
afterEach(() => {
  process.env = { ...saved };
  globalThis.fetch = realFetch;
  console.error = realError;
});

/** Tokens like the real one, as far as Pantry reads it: the claims in the middle, with the end in them. */
const part = (text: string) => Buffer.from(text).toString("base64url");
const HEADER = part('{"alg":"RS256"}');
const claims = (json: string) => [HEADER, part(json), part("signature")].join(".");
const token = (endsInMs: number) => claims(JSON.stringify({ exp: Math.floor((Date.now() + endsInMs) / 1_000) }));
const DAY = 86_400_000;
const CHATGPT = { auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { access_token: token(DAY), refresh_token: "r" } };
const signIn = (home: string, auth: unknown = CHATGPT) =>
  writeFileSync(path.join(home, "auth.json"), typeof auth === "string" ? auth : JSON.stringify(auth), { mode: 0o600 });

function tempDir(t: TestContext) {
  const dir = makeTempDir("cli");
  t.after(() => removeTempDir(dir));
  return dir;
}

/** Links to files take a right on Windows that not every user has. Links to folders do not, as junctions. */
const CAN_LINK = (() => {
  const dir = makeTempDir("link");
  try {
    symlinkSync(path.join(dir, "x"), path.join(dir, "y"));
    return true;
  } catch {
    return false;
  } finally {
    removeTempDir(dir);
  }
})();
const linkFolder = (to: string, at: string) =>
  WINDOWS ? assert.equal(spawnSync(system32(process.env, "cmd.exe"), ["/c", "mklink", "/J", at, to]).status, 0) : symlinkSync(to, at);

/** One provider with its stand-in, every API key set as well, and an environment of its own. */
function setup(t: TestContext, who: CliProvider, play: Record<string, unknown> = {}, env: Record<string, string> = {}) {
  const home = tempDir(t);
  const dataDir = tempDir(t);
  const cli = cliStub(tempDir(t), who, ANSWER);
  cli.play(play);
  if (who === "codex") signIn(home);
  process.env = {
    NODE_ENV: "test", ...BASE_ENV, HOME: home, LANG: "C", TERM: "dumb", XDG_RUNTIME_DIR: home, CODEX_HOME: home, NODE_OPTIONS: "",
    ...SECRETS, DATA_DIR: dataDir, AI_PROVIDER: who, [`${who.toUpperCase()}_BIN`]: cli.bin, ...env,
  };
  const ask = (more: Record<string, unknown> = {}) =>
    generateStructuredJson({ role: "recipe", name: "answer", system: "SYS", user: "USR", schema: Answer, maxTokens: 9, ...more });
  /** The message shown when it fails. Whatever goes wrong, no API is called and no folder is left. */
  const fails = async (more?: Record<string, unknown>) => {
    const err = await ask(more).then(() => assert.fail("should have failed"), (e: Error) => e);
    assert.equal(fetched, 0, "a subscription run must never turn to an API");
    assert.deepEqual(jobDirs(dataDir), []);
    return err.message;
  };
  const asked = () => cli.log().some((l) => l.asked);
  return { home, cli, dataDir, ask, fails, asked };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(ready: () => unknown) {
  for (const end = Date.now() + 10_000; !ready(); ) {
    assert.ok(Date.now() < end, "waited too long");
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ---------------------------------------------------------------------------
// The supervisor

/** Runs a line of JavaScript as the program. */
const runNode = (dataDir: string, code: string, more: Partial<Parameters<typeof runCli>[0]> = {}) =>
  withJobDir(dataDir, (jobDir) =>
    runCli<any>({
      jobDir, bin: process.execPath, timeoutMs: 20_000, args: ["-e", code],
      session: async (io) => {
        const lines: string[] = [];
        io.onLine((l) => void lines.push(l));
        io.end("in");
        return { lines, ...(await io.closed) };
      },
      ...more,
    }),
  );
/** Less than the grace period of a program that is asked to stop. Windows has none, only slower starts. */
const QUICK = WINDOWS ? 10_000 : 2_500;
const codeOf = async (p: Promise<unknown>) => {
  const err = await p.then(() => assert.fail("should have failed"), (e: unknown) => e);
  assert.ok(err instanceof CliError, String(err));
  return err.code;
};

test("only the listed variables reach a program", () => {
  const kept = { HOME: "h", PATH: "p", USER: "u", LOGNAME: "l", LANG: "c", TERM: "t", TMPDIR: "t", XDG_CONFIG_HOME: "1", XDG_DATA_HOME: "2", XDG_CACHE_HOME: "3", XDG_STATE_HOME: "4", XDG_RUNTIME_DIR: "5" };
  const base = { NODE_ENV: "test", NODE_OPTIONS: "n", CODEX_HOME: "c", ...SECRETS, ...kept } as NodeJS.ProcessEnv;
  assert.deepEqual(childEnv(base, "linux"), kept);
  assert.deepEqual(childEnv({ ...base, SystemRoot: "s", Path: "other" }, "darwin"), kept);
});

test("Windows: the same list and what programs need there, whatever the letters, each name once", () => {
  const kept = {
    HOME: "h", USERPROFILE: "u", HOMEDRIVE: "C:", HOMEPATH: "p", APPDATA: "a", LOCALAPPDATA: "l", SystemRoot: "s", SystemDrive: "v", WINDIR: "w", COMSPEC: "c",
    PATHEXT: "e", TEMP: "t", TMP: "m", ProgramFiles: "f", "ProgramFiles(x86)": "x", ProgramData: "d",
  };
  const odd = Object.fromEntries(Object.entries(kept).map(([k, v], i) => [i % 2 ? k.toLowerCase() : k.toUpperCase(), v]));
  const secrets = Object.fromEntries(Object.entries(SECRETS).flatMap(([k, v]) => [[k, v], [k.toLowerCase(), v]]));
  assert.deepEqual(childEnv({ NODE_ENV: "test", node_options: "n", ...secrets, ...odd, Path: "p" } as NodeJS.ProcessEnv, "win32"), { PATH: "p", ...kept });
  assert.deepEqual(childEnv({ NODE_ENV: "test", Path: "second", PATH: "first" } as NodeJS.ProcessEnv, "win32"), { PATH: "first" });

  assert.equal(system32({ NODE_ENV: "test", SYSTEMROOT: "D:\\Win" } as NodeJS.ProcessEnv, "taskkill.exe"), "D:\\Win\\System32\\taskkill.exe");
  for (const SystemRoot of ["", "Windows", "\\\\server\\share", 'C:\\a"b']) {
    assert.equal(system32({ NODE_ENV: "test", SystemRoot } as NodeJS.ProcessEnv, "cmd.exe"), "C:\\Windows\\System32\\cmd.exe");
  }
  const home = (env: Record<string, string>) => homeOf({ NODE_ENV: "test", ...env } as NodeJS.ProcessEnv);
  assert.deepEqual(
    [home({ HOME: "/h", USERPROFILE: "C:\\u" }), home({ HOME: "", USERPROFILE: "C:\\u" }), home({ HOMEDRIVE: "D:", HOMEPATH: "\\me" }), home({ HOMEPATH: "\\me" })],
    ["/h", "C:\\u", "D:\\me", homedir()],
  );
});

// ---------------------------------------------------------------------------
// Which file is started. The rules of Windows, on any system.

/** A folder with these files, and what Pantry would start there. */
function windowsTools(t: TestContext) {
  const dirs = [tempDir(t), tempDir(t)];
  const put = (dir: number, name: string, text = "") => {
    const file = path.join(dirs[dir], ...name.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const env = { NODE_ENV: "test", Path: ["", ".", "relative", `"${dirs[0]}"`, dirs[1]].join(";") } as NodeJS.ProcessEnv;
  return { dirs, put, start: (bin: string) => resolveCommand(bin, env, "win32") };
}
const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof CliError, String(err));
    return `${err.code}: ${err.detail}`;
  }
  return assert.fail("should have been refused");
};
const UNSUPPORTED = "not_found: unsupported_windows_shim";

test("Windows: PATH is searched folder by folder, and in each a program comes before a script", (t) => {
  const { dirs, put, start } = windowsTools(t);
  assert.equal(refusal(() => start("tool")), "not_found: not in PATH");
  const script = put(1, "node_modules/tool/cli.js");
  put(1, "tool.cmd", npmShim("node_modules\\tool\\cli.js"));
  assert.deepEqual(start("tool"), { command: process.execPath, argsPrefix: [script] });
  const exe = put(1, "tool.exe");
  assert.deepEqual(start("tool"), { command: exe, argsPrefix: [] });
  assert.deepEqual(start("tool.cmd"), { command: process.execPath, argsPrefix: [script] }, "a name with its ending is that file only");
  put(0, "tool"); // what npm puts next to it for other shells
  mkdirSync(path.join(dirs[0], "tool.exe"));
  assert.deepEqual(start("tool"), { command: exe, argsPrefix: [] });
  put(0, "tool.bat", "@echo off");
  assert.equal(refusal(() => start("tool")), UNSUPPORTED, "the first folder decides, also when it has only this");
  const com = put(0, "tool.com");
  assert.deepEqual(start("tool"), { command: com, argsPrefix: [] });

  // A full path, with or without its ending, and a script itself.
  assert.deepEqual(start(exe), { command: exe, argsPrefix: [] });
  assert.deepEqual(start(exe.slice(0, -4)), { command: exe, argsPrefix: [] });
  for (const name of ["a.js", "b.mjs", "c.cjs"]) {
    const file = put(0, name);
    assert.deepEqual(start(file), { command: process.execPath, argsPrefix: [file] });
  }
  for (const bin of ["\\\\server\\share\\tool.exe", "//server/share/tool.exe", "bin\\tool.exe", "./tool", "C:tool.exe"]) {
    assert.equal(refusal(() => start(bin)), "not_found: not a name or a full path", bin);
  }
});

test("elsewhere a name is left to the system, and a Node script runs in this Node", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "cli.mjs");
  const start = (bin: string) => resolveCommand(bin, { NODE_ENV: "test" } as NodeJS.ProcessEnv, "linux");
  for (const bin of ["claude", "cli.js", path.join(dir, "claude")]) assert.deepEqual(start(bin), { command: bin, argsPrefix: [] });
  assert.equal(refusal(() => start(file)), "not_found: not a regular file");
  writeFileSync(file, "");
  assert.deepEqual(start(file), { command: process.execPath, argsPrefix: [file] });
  if (CAN_LINK) {
    symlinkSync(file, path.join(dir, "link.mjs"));
    assert.equal(refusal(() => start(path.join(dir, "link.mjs"))), "not_found: not a regular file");
    assert.equal(refusal(() => resolveCommand(path.join(dir, "link.mjs"), { NODE_ENV: "test" } as NodeJS.ProcessEnv, "win32")), "not_found: not a regular file");
  }
});

/** What the package managers write, besides npmShim. */
const SHIMS = {
  "npm 11": (script: string) =>
    npmShim(script).replace("  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n", "").replace('& "%_prog%"', '& set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"'),
  "npm 6": (script: string) =>
    `@ECHO off\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\n"%_prog%"  "%dp0%\\${script}" %*\r\nENDLOCAL\r\nEXIT /b %errorlevel%\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n`,
  "npm 5 and yarn": (script: string) =>
    `@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\${script}" %*\r\n) ELSE (\r\n  @SETLOCAL\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  "%~dp0\\${script}" %*\r\n)`,
  pnpm: (script: string) =>
    `@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\${script}" %*\r\n) ELSE (\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  "%~dp0\\${script}" %*\r\n)\r\n`,
};

test("Windows: a .cmd file counts only when it is exactly what a package manager writes for one Node program inside its folder", (t) => {
  const { dirs, put, start } = windowsTools(t);
  const script = put(0, "node_modules/@scope/my tool/cli.js");
  const at = "node_modules\\@scope\\my tool\\cli.js";
  for (const [who, shim] of Object.entries({ npm: npmShim, ...SHIMS })) {
    for (const text of [shim(at), shim(at).replaceAll("\r\n", "\n")]) {
      put(0, "tool.cmd", text);
      assert.deepEqual(start("tool"), { command: process.execPath, argsPrefix: [script] }, who);
    }
  }

  put(0, "other.js");
  put(0, "run.exe");
  put(1, "outside.js");
  const good = npmShim(at);
  const run = '"%_prog%"  "%dp0%';
  const bad: Record<string, string> = {
    "one more command": `${good}calc.exe\r\n`,
    "one more command in front": `calc.exe\r\n${good}`,
    "a command on the same line": good.replace("%*", "%* & calc.exe"),
    "a remark": good.replace("SETLOCAL", "SETLOCAL\r\nREM hello"),
    "a variable": good.replace("SETLOCAL", "SETLOCAL\r\nSET NODE_OPTIONS=--require C:\\x.js"),
    "a variable in the old form": SHIMS.pnpm(at).replace("@SETLOCAL", '@SETLOCAL\r\n@SET "ANTHROPIC_API_KEY=x"'),
    "a search path for modules": SHIMS.pnpm(at).replace("@SETLOCAL", '@SETLOCAL\r\n@SET "NODE_PATH=C:\\x"'),
    "another program": good.replaceAll("node", "bun"),
    "an argument for node": good.replace(run, '"%_prog%" --inspect "%dp0%'),
    "an argument for the program": good.replace("%*", "--yes %*"),
    "no arguments passed on": good.replace(" %*", ""),
    "two programs": SHIMS.pnpm(at).replace(`node  "%~dp0\\${at}"`, 'node  "%~dp0\\other.js"'),
    "a line missing": good.replace("SETLOCAL\r\n", ""),
    "not Node": '@ECHO off\r\n"%~dp0\\run.exe" %*\r\n',
    "npm's own form for a program that is not Node": '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\run.exe"   %*\r\n',
    "a script that is no script": npmShim("run.exe"),
    "a script that is not there": npmShim("missing.js"),
    "a script in a folder above": npmShim(`..\\${path.basename(dirs[1])}\\outside.js`),
    "a way out and back in": npmShim(`..\\${path.basename(dirs[1])}\\..\\${path.basename(dirs[1])}\\outside.js`),
    "too large": good + "\r\n".repeat(9_000),
    empty: "",
  };
  for (const [what, text] of Object.entries(bad)) {
    for (const name of ["tool.cmd", "tool.bat"]) {
      const file = put(0, name, text);
      assert.equal(refusal(() => start(file)), UNSUPPORTED, `${what} (${name})`);
    }
  }

  // The same through links.
  linkFolder(dirs[1], path.join(dirs[0], "way-out"));
  put(0, "tool.cmd", npmShim("way-out\\outside.js"));
  assert.equal(refusal(() => start("tool.cmd")), UNSUPPORTED);
  // A neighbour whose name differs in the size of its letters only, where the disk can tell the two apart.
  const near = tempDir(t);
  if (WINDOWS) spawnSync(system32(process.env, "fsutil.exe"), ["file", "setCaseSensitiveInfo", near, "enable"]);
  mkdirSync(path.join(near, "Tools"));
  if (existsSync(path.join(near, "tools"))) t.diagnostic("this disk does not tell Tools from tools");
  else {
    mkdirSync(path.join(near, "tools"));
    writeFileSync(path.join(near, "tools", "cli.js"), "");
    writeFileSync(path.join(near, "Tools", "tool.cmd"), npmShim("..\\tools\\cli.js"));
    assert.equal(refusal(() => start(path.join(near, "Tools", "tool.cmd"))), UNSUPPORTED);
    linkFolder(path.join(near, "tools"), path.join(near, "Tools", "in"));
    writeFileSync(path.join(near, "Tools", "tool.cmd"), npmShim("in\\cli.js"));
    assert.equal(refusal(() => start(path.join(near, "Tools", "tool.cmd"))), UNSUPPORTED);
  }
  if (CAN_LINK) {
    symlinkSync(script, path.join(dirs[0], "link.js"));
    put(0, "tool.cmd", npmShim("link.js"));
    assert.equal(refusal(() => start("tool.cmd")), UNSUPPORTED);
    put(0, "real.cmd", good);
    symlinkSync(path.join(dirs[0], "real.cmd"), path.join(dirs[0], "linked.cmd"));
    assert.equal(refusal(() => start("linked.cmd")), UNSUPPORTED);
  }
  // The user is told what to do about it.
  const said = cliMessage(new CliError("not_found", "unsupported_windows_shim"), { provider: "codex", label: "Codex CLI", bin: "codex", quotaReserve: 0, requireTier: "" }, "");
  assert.match(said, /was not started\. Set CODEX_BIN in \.env to the full path of its \.exe, or of its Node script/);
});

test("whether a path is inside another is told step by step, and only the letter of a drive is the same large and small", () => {
  const inside: [string, string, boolean][] = [
    ["C:\\Tools", "C:\\Tools\\cli.js", true], ["c:\\Tools", "C:\\Tools\\a\\cli.js", true], ["C:\\Tools\\", "C:/Tools/cli.js", true], ["C:\\", "C:\\cli.js", true],
    ["C:\\Tools", "C:\\tools\\cli.js", false], ["C:\\Tools\\a", "C:\\Tools\\A\\cli.js", false], ["C:\\Tools", "D:\\Tools\\cli.js", false],
    ["C:\\Tools", "C:\\Tools", false], ["C:\\Tools", "C:\\Tools\\", false], ["C:\\Tools", "C:\\Tools2\\cli.js", false], ["C:\\Tools", "C:\\", false],
    ["C:\\Tools", "C:\\Tools\\..\\x\\cli.js", false], ["\\\\server\\a", "\\\\server\\a\\cli.js", true], ["\\\\server\\a", "\\\\server\\A\\cli.js", false],
    ["/opt/tools", "/opt/tools/cli.js", true], ["/", "/cli.js", true], ["/opt/tools", "/opt/Tools/cli.js", false], ["/opt/tools", "/opt/tools", false], ["/opt/a", "/opt/a\\b/cli.js", false],
  ];
  for (const [root, target, yes] of inside) assert.equal(isInsideCanonical(root, target), yes, `${target} in ${root}`);
  const same: [string, string, boolean][] = [
    ["c:\\Users\\a", "C:\\Users\\a", true], ["C:/Users/a", "C:\\Users\\a\\", true], ["C:\\Users\\a", "C:\\users\\a", false], ["C:\\Users\\a", "C:\\Users", false],
    ["/home", "/home/", true], ["/home", "/Home", false],
  ];
  for (const [a, b, yes] of same) assert.deepEqual([sameCanonicalPath(a, b), sameCanonicalPath(b, a)], [yes, yes], `${a} and ${b}`);
});

test("a program installed the Windows way starts without a shell, and gets its arguments as they are", (t) => {
  const dir = tempDir(t);
  const cli = cliStub(dir, "claude", ANSWER, "win32");
  const { command, argsPrefix } = resolveCommand("claude", { NODE_ENV: "test", PATH: dir } as NodeJS.ProcessEnv, "win32");
  const args = ["auth", "", 'a "b" %PATH% & c', '{"mcpServers":{}}', "two\nlines"];
  assert.equal(spawnSync(command, [...argsPrefix, ...args], { cwd: tempDir(t), input: "", env: { NODE_ENV: "test", ...BASE_ENV } }).status, 0);
  assert.deepEqual(cli.log()[0].args, args);
});

// ---------------------------------------------------------------------------

test("a run has a private folder, whole lines and the end of stderr, and leaves nothing behind", async (t) => {
  const dataDir = tempDir(t);
  const code = "console.log(process.cwd(), require('fs').statSync('.').mode & 0o777); process.stdout.write('one\\ntw'); setTimeout(() => { process.stdout.write('o\\nlast'); process.stderr.write('x'.repeat(20000) + 'END'); process.exitCode = 3; }, 30)";
  const out = await runNode(dataDir, code);
  const [, dir, mode] = /^(.*) (\d+)$/.exec(out.lines.shift())!;
  assert.deepEqual([out.lines, out.code, out.stderr.length], [["one", "two", "last"], 3, 8192]);
  assert.match(out.stderr, /END$/);
  assert.match(path.relative(dataDir, dir), new RegExp(`^tmp[/\\\\]run-${process.pid}-[0-9a-f-]{36}$`));
  if (!WINDOWS) assert.equal(Number(mode), 0o700);
  assert.deepEqual(jobDirs(dataDir), []);
});

test("too much output ends the run at once, while it is still being written", async (t) => {
  const dataDir = tempDir(t);
  const started = Date.now();
  const flood = "process.on('SIGTERM', () => {}); const go = () => { while (process.stdout.write('x'.repeat(65536))); process.stdout.once('drain', go); }; go()";
  assert.equal(await codeOf(runNode(dataDir, flood)), "too_large");
  assert.ok(Date.now() - started < QUICK, "no grace period for this one");
  assert.deepEqual(jobDirs(dataDir), []);
});

test("a timeout and an ordinary end both take the whole family of processes along", async (t) => {
  // Starts something that ignores a polite request to stop, and says its number.
  const family =
    "const c = require('child_process').spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); console.log('up'); setInterval(() => {}, 1000)\"], { stdio: ['ignore', 'pipe', 'inherit'] });" +
    "c.stdout.once('data', () => { console.log(c.pid); END });";
  for (const [how, end] of [["timeout", "setInterval(() => {}, 1000)"], ["ends", "c.unref(); c.stdout.destroy()"]]) {
    const dataDir = tempDir(t);
    let pid = 0;
    const run = runNode(dataDir, family.replace("END", end), {
      timeoutMs: how === "timeout" ? (WINDOWS ? 4_000 : 1_000) : 20_000,
      session: async (io) => {
        io.onLine((l) => void (pid = Number(l)));
        return (await io.closed).code;
      },
    });
    if (how === "ends") assert.equal(await run, 0);
    else assert.equal(await codeOf(run), "timeout");
    assert.ok(pid > 0);
    if (WINDOWS) await until(() => !alive(pid)); // there the system ends it, a moment later
    assert.equal(alive(pid), false, `${how}: ${pid} is still there`);
    assert.deepEqual(jobDirs(dataDir), []);
  }
  assert.equal(await killGroup(process.pid), true); // not a group of ours: nothing is sent
});

test("folders of dead servers go, those of living ones stay", async (t) => {
  const dataDir = tempDir(t);
  await cleanDeadJobDirs(dataDir); // no folder yet
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const keep = [`run-${process.pid}-a`, `run-${process.ppid}-b`, "run-0-c", "run-x-d", "something-else"];
  for (const d of [...keep, `run-${dead}-e`]) mkdirSync(path.join(dataDir, "tmp", d), { recursive: true });
  await cleanDeadJobDirs(dataDir);
  assert.deepEqual(jobDirs(dataDir).sort(), keep.sort());
});

const LINUX = existsSync("/proc/self/stat");

test("what a killed server left running is ended by the next one", async (t) => {
  const dataDir = tempDir(t);
  const cli = cliStub(tempDir(t), "claude", ANSWER);
  cli.play({ stay: true, lines: [] });
  const exec = new URL("./cli-exec.ts", import.meta.url).href;
  const code = `import { runCli, withJobDir } from ${JSON.stringify(exec)};
    await withJobDir(${JSON.stringify(dataDir)}, (jobDir) =>
      runCli({ jobDir, bin: ${JSON.stringify(cli.bin)}, timeoutMs: 60000, args: ["x"], session: (io) => { io.end("in"); return io.closed; } }));`;
  const server = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "ignore" });
  const gone = new Promise((r) => server.on("exit", r));
  t.after(() => server.kill("SIGKILL"));
  await until(() => cli.log().length);
  const file = path.join(dataDir, "tmp", jobDirs(dataDir)[0], ".owner.json");
  await until(() => JSON.parse(readFileSync(file, "utf8")).childPid);
  const owner = JSON.parse(readFileSync(file, "utf8"));
  t.after(() => { if (alive(owner.childPid)) process.kill(owner.childPid, "SIGKILL"); });
  const started = WINDOWS ? realpathSync.native(process.execPath) : cli.bin;
  assert.deepEqual([owner.serverPid, owner.bin, statSync(file).mode & 0o777], [server.pid, started, PRIVATE]);
  assert.ok(owner.childStart);
  if (WINDOWS) assert.equal(startOf(owner.childPid), owner.childStart, "Windows itself gives the very same time");

  await cleanDeadJobDirs(dataDir);
  assert.ok(alive(owner.childPid) && existsSync(file), "its server is still running");
  server.kill("SIGKILL");
  await gone;
  // Windows ends the program together with its server.
  if (WINDOWS) await until(() => !alive(owner.childPid));
  else assert.ok(alive(owner.childPid), "nobody was left to stop it");
  await cleanDeadJobDirs(dataDir);
  assert.equal(alive(owner.childPid), false);
  assert.deepEqual(jobDirs(dataDir), []);
});

test("a process that only has the number of an old one is never signalled", { skip: !LINUX }, async (t) => {
  const dataDir = tempDir(t);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const other = spawn(process.execPath, ["-e", "console.log('up'); setInterval(() => {}, 1000)"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => other.kill("SIGKILL"));
  await new Promise((r) => other.stdout.once("data", r));
  const childPid = other.pid!;
  const childStart = readFileSync(`/proc/${childPid}/stat`, "utf8").split(") ")[1].split(" ")[19];
  const bin = path.basename(process.execPath);
  const notes = [
    { childPid, childStart: String(Number(childStart) - 1), bin }, { childPid, childStart: null, bin }, { childPid, childStart, bin: "/opt/some-cli" },
    { childPid, childStart, bin: "" }, { childPid: -childPid, childStart, bin }, { childPid: String(childPid), childStart, bin }, { childPid: 1, childStart, bin }, null,
  ];
  for (const [i, note] of notes.entries()) {
    mkdirSync(path.join(dataDir, "tmp", `run-${dead}-${i}`), { recursive: true });
    writeFileSync(path.join(dataDir, "tmp", `run-${dead}-${i}`, ".owner.json"), JSON.stringify(note));
  }
  await cleanDeadJobDirs(dataDir);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual([other.exitCode, other.signalCode], [null, null]);
  assert.deepEqual(jobDirs(dataDir), []); // the old folders go all the same
});

/** Something that runs on its own, and a server number that is not in use. */
async function stranger(t: TestContext, dataDir: string) {
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const other = spawn(process.execPath, ["-e", "console.log('up'); setInterval(() => {}, 1000)", "a-mark"], { detached: true, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => other.kill("SIGKILL"));
  await new Promise((r) => other.stdout.once("data", r));
  /** Leaves a folder with this note, cleans up, and says what is still there: the process, the folder. */
  const after = async (note: Record<string, unknown>, platform = process.platform) => {
    const name = `run-${dead}-x`;
    const jobDir = path.join(dataDir, "tmp", name);
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(path.join(jobDir, ".owner.json"), JSON.stringify({ childPid: other.pid, ...note }));
    await cleanDeadJobDirs(dataDir, platform);
    await new Promise((r) => setTimeout(r, 100));
    const left = [other.exitCode === null && other.signalCode === null, jobDirs(dataDir).includes(name)];
    rmSync(jobDir, { recursive: true, force: true });
    return left;
  };
  return { pid: other.pid!, after };
}
const UTC = { NODE_ENV: "test", LC_ALL: "C", TZ: "UTC" } as const;

test("macOS: only a process that is shown to be ours is ended, and without a way to tell the folder stays", { skip: WINDOWS || !existsSync("/bin/ps") }, async (t) => {
  const { pid, after } = await stranger(t, tempDir(t));
  const childStart = spawnSync("/bin/ps", ["-ww", "-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: UTC }).stdout.trim().replace(/\s+/g, " ");
  assert.match(childStart, /^\w+ \w+ \d+ [\d:]+ \d{4}$/);
  const bin = process.execPath;
  assert.deepEqual(await after({ childStart: "Thu Jan 1 00:00:00 2026", bin }, "darwin"), [true, false], "the number is somebody else's now");
  assert.deepEqual(await after({ childStart, bin: "/opt/some-cli" }, "darwin"), [true, true]);
  for (const start of [null, "", 5]) assert.deepEqual(await after({ childStart: start, bin }, "darwin"), [true, true]);
  assert.deepEqual(await after({ childStart, bin }, "darwin"), [false, false]);
});

/**
 * The Windows side of cli-exec.ts, run elsewhere: a Node that says it is on
 * Windows, and a stand-in for powershell.exe, which is found in PATH under
 * its whole Windows path as a name. It does what the class in windows-jobs.ts does,
 * with a process group for a box. That class itself only runs on Windows.
 */
const JOB_STANDIN = `
  const { spawn } = require("child_process"), net = require("net"), fs = require("fs"), path = require("path");
  const MODE = fs.readFileSync(path.join(__dirname, "mode"), "utf8");
  const note = (line) => fs.appendFileSync(path.join(__dirname, "calls"), line + "\\n");
  const say = (...words) => process.stdout.write(words.join(" ") + "\\r\\n");
  const text = (field) => Buffer.from(field, "base64").toString();
  /** As CommandLineToArgvW does it. */
  const split = (line) => {
    const args = [""]; let quoted = false, open = false;
    for (let i = 0; i < line.length; i++) {
      const slashes = /^\\\\*/.exec(line.slice(i))[0].length;
      if (slashes) {
        i += slashes;
        if (line[i] !== '"') { args[args.length - 1] += "\\\\".repeat(slashes); i--; }
        else { args[args.length - 1] += "\\\\".repeat(slashes >> 1); if (slashes % 2) args[args.length - 1] += '"'; else i--; }
        open = true;
      } else if (line[i] === '"') { quoted = !quoted; open = true; }
      else if (/[ \\t]/.test(line[i]) && !quoted) { if (open) args.push(""); open = false; }
      else { args[args.length - 1] += line[i]; open = true; }
    }
    return open ? args : args.slice(0, -1);
  };
  const jobs = new Map(), TIME = "134116776000000000";
  let first = true;
  require("readline").createInterface({ input: process.stdin }).on("close", () => process.exit()).on("line", (line) => {
    if (first) {
      first = false;
      note(/^using System;.*class PantryJobs/.test(line) ? "start" : "start without the class");
      return MODE === "broken" ? say("broken - SOURCE_CODE_ERROR") : say("ready", process.pid, TIME);
    }
    const [order, id, ...fields] = line.split(" ");
    if (order === "kill") {
      note("kill " + fields[0]);
      if (MODE !== "stuck") try { process.kill(-jobs.get(id), "SIGKILL"); } catch {}
      return say("killed", id, MODE === "stuck" ? 0 : 1);
    }
    if (order === "recover") {
      const said = [];
      for (let i = 1; i < fields.length; i += 6) {
        const [name, helper, made, child, childMade, bin] = fields.slice(i, i + 6);
        note(["recover", text(name), helper, made, child, childMade, text(bin)].join(" "));
        if (MODE === "" && child > 0) try { process.kill(-child, "SIGKILL"); } catch {}
        said.push(MODE === "" ? "ok" : "OpenProcess-5");
      }
      return say("recovered", id, ...said);
    }
    const [box, program, commandLine, cwd, env, ...names] = fields.map(text);
    const { jobName, helperPid, helperStart, childPid } = JSON.parse(fs.readFileSync(path.join(cwd, ".owner.json"), "utf8"));
    note(jobName === box && helperPid === process.pid && helperStart === TIME && !childPid ? "spawn" : "spawn without a note");
    if (MODE === "lost") return process.exit(1);
    if (MODE === "refused") return say("failed", id, "CreateProcessW", 193);
    if (MODE === "stranger") net.connect(names[0]).on("error", () => {});
    const pipes = names.map((n) => net.connect(n).on("error", () => {}));
    const variables = Object.fromEntries(env.split("\\0").filter(Boolean).map((v) => [v.slice(0, v.indexOf("=")), v.slice(v.indexOf("=") + 1)]));
    const child = spawn(program, split(commandLine).slice(1), { cwd, env: variables, detached: true });
    jobs.set(id, child.pid);
    child.stdin.on("error", () => {});
    pipes[0].pipe(child.stdin); child.stdout.pipe(pipes[1]); child.stderr.pipe(pipes[2]);
    say("spawned", id, child.pid, TIME);
    if (MODE === "dies") return process.exit(1);
    child.on("exit", (code) => say("exit", id, code ?? 1));
  });`;

function fakeWindows(t: TestContext) {
  const tools = tempDir(t);
  const tool = (name: string, code: string) => writeFileSync(path.join(tools, `C:\\Windows\\System32\\${name}`), `#!${process.execPath}\n${code}`, { mode: 0o755 });
  const calls = path.join(tools, "calls");
  const powershell = (mode: string) => {
    writeFileSync(path.join(tools, "mode"), mode);
    tool("WindowsPowerShell\\v1.0\\powershell.exe", `
      const at = process.argv.indexOf("-InputFormat");
      if (process.argv[at + 1] !== "None") process.exit(1);
      ${JOB_STANDIN}`);
  };
  powershell("");
  const cli = cliStub(tools, "claude", ANSWER, "win32");
  const exec = new URL("./cli-exec.ts", import.meta.url).href;
  const run = (body: string) => {
    const code = `Object.defineProperty(process, "platform", { value: "win32" });
      const { runCli, withJobDir, cleanDeadJobDirs } = await import(${JSON.stringify(exec)});
      const go = (dataDir, args, timeoutMs = 20_000) => withJobDir(dataDir, (jobDir) => runCli({ jobDir, bin: "claude", timeoutMs, args, session: (io) => { io.end("in"); return io.closed; } }))
        .then((end) => String(end.code), (err) => (err.code + ": " + err.detail).trim());
      ${body}`;
    // Not killed at the end: with nothing left to do it has to end by itself.
    const done = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", cwd: tools, env: { NODE_ENV: "test", PATH: tools }, timeout: 60_000 });
    assert.equal(done.status, 0, `${done.signal} ${done.stderr}`);
    return done.stdout.trim();
  };
  return {
    cli, run, powershell,
    /** What the stand-in was asked since the last time. */
    asked: () => { const lines = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []; rmSync(calls, { force: true }); return lines; },
    go: (dataDir: string, arg: string, ms?: number) => run(`console.log(await go(${JSON.stringify(dataDir)}, [${JSON.stringify(arg)}], ${ms}))`),
  };
}
const ownerIn = (dataDir: string) => JSON.parse(readFileSync(path.join(dataDir, "tmp", jobDirs(dataDir)[0], ".owner.json"), "utf8"));
const endLater = (t: TestContext, pid: number) => t.after(() => { if (alive(pid)) process.kill(pid, "SIGKILL"); });

test("Windows: every program is in a box, which is ended and seen empty before the folder goes", { skip: WINDOWS }, (t) => {
  const w = fakeWindows(t);
  const dataDir = tempDir(t);
  assert.equal(w.go(dataDir, "auth"), "0");
  assert.deepEqual(w.asked(), ["start", "spawn", "kill 5000"], "also after one that ended by itself: what it started may still be there");
  assert.deepEqual(w.cli.log()[0].args, ["auth"]);
  assert.doesNotMatch(JSON.stringify(w.cli.log()[0].env), /NODE_ENV/);
  assert.equal(w.run(`console.log((await Promise.all(["auth", "login", "auth"].map((a) => go(${JSON.stringify(dataDir)}, [a])))).join())`), "0,0,0");
  assert.deepEqual(w.asked().sort(), ["kill 5000", "kill 5000", "kill 5000", "spawn", "spawn", "spawn", "start"], "one helper for all");
  w.cli.play({ stay: true, lines: [] });
  assert.equal(w.go(dataDir, "x", 1_500), "timeout:");
  assert.deepEqual([w.asked(), jobDirs(dataDir)], [["start", "spawn", "kill 5000"], []]);
});

test("Windows: without a box nothing runs, and a box that was not seen empty keeps its folder", { skip: WINDOWS }, (t) => {
  const w = fakeWindows(t);
  w.cli.play({ stay: true, lines: [] });
  const nothing = tempDir(t);
  w.powershell("broken");
  assert.equal(w.go(nothing, "x"), "crashed: no Windows job object: powershell SOURCE_CODE_ERROR");
  w.powershell("refused");
  assert.equal(w.go(nothing, "x"), "not_found: CreateProcessW 193");
  assert.deepEqual([w.cli.log(), jobDirs(nothing)], [[], []]);
  w.powershell("stranger");
  assert.equal(w.go(nothing, "x"), "crashed: no Windows job object: somebody else at the pipes");
  assert.deepEqual([w.cli.log().filter((l) => l.stdin), jobDirs(nothing)], [[], []], "nothing was written into the pipe");

  // Gone before it said whether it had started the program.
  const unsure = tempDir(t);
  w.powershell("lost");
  assert.equal(w.go(unsure, "x"), "crashed: no Windows job object: powershell ended");
  assert.equal(jobDirs(unsure).length, 1);
  const shown = cliMessage(new CliError("crashed", "no Windows job object: powershell ended"), { provider: "codex", label: "Codex CLI", bin: "codex", quotaReserve: 0, requireTier: "" }, "");
  assert.match(shown, /^Codex CLI was not started: Windows PowerShell/);

  for (const [mode, said] of [["stuck", "timeout:"], ["dies", "null"]]) {
    const dataDir = tempDir(t);
    w.powershell(mode);
    assert.equal(w.go(dataDir, "x", 1_500), said, mode);
    const { childPid, childStart } = ownerIn(dataDir);
    endLater(t, childPid);
    assert.equal(childStart, "134116776000000000");
  }
});

test("Windows: a second program is not started where the first was not seen to end", { skip: WINDOWS }, (t) => {
  const w = fakeWindows(t);
  const dataDir = tempDir(t);
  w.powershell("stuck");
  const said = w.run(`console.log(await withJobDir(${JSON.stringify(dataDir)}, async (jobDir) => {
    const one = () => runCli({ jobDir, bin: "claude", timeoutMs: 20_000, args: ["auth"], session: (io) => { io.end(); return io.closed; } }).then((end) => end.code, (err) => err.detail);
    return [await one(), await one()].join();
  }))`);
  assert.equal(said, "0,no Windows job object: the last one is still in use");
  assert.deepEqual([w.asked(), jobDirs(dataDir).length], [["start", "spawn", "kill 5000"], 1]);
});

test("Windows: the next server has the boxes of a dead one ended, and keeps each folder of which that is not certain", { skip: WINDOWS }, (t) => {
  const w = fakeWindows(t);
  w.cli.play({ stay: true, lines: [] });
  w.powershell("stuck");
  const dataDir = tempDir(t);
  for (let i = 0; i < 2; i++) w.go(dataDir, "x", 1_500);
  const owners = jobDirs(dataDir).map((d) => JSON.parse(readFileSync(path.join(dataDir, "tmp", d, ".owner.json"), "utf8")));
  for (const { childPid } of owners) endLater(t, childPid);
  const clean = () => {
    w.asked();
    w.run(`await cleanDeadJobDirs(${JSON.stringify(dataDir)})`);
    return [jobDirs(dataDir).length, ...owners.map((o) => alive(o.childPid))];
  };
  const orders = owners.map((o) => `recover ${o.jobName} ${o.helperPid} ${o.helperStart} ${o.childPid} ${o.childStart} ${o.bin}`);
  w.powershell("denied");
  assert.deepEqual(clean(), [2, true, true]);
  assert.deepEqual(w.asked(), ["start", ...orders], "both in one order, since they can have one helper");
  w.powershell("broken");
  assert.deepEqual(clean(), [2, true, true]);
  w.powershell("");
  assert.deepEqual(clean(), [0, false, false]);
  assert.deepEqual(w.asked(), ["start", ...orders]);
});

test("Windows: a folder without a note that says what can be running in it stays", { skip: WINDOWS }, (t) => {
  const w = fakeWindows(t);
  const dataDir = tempDir(t);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const good = { serverPid: dead, jobName: "Local\\pantry-job-01234567-89ab-cdef-0123-456789abcdef", helperPid: 4_000_000, helperStart: "134116776000000000", bin: "C:\\node.exe" };
  const { jobName, helperPid, helperStart, bin, ...rest } = good;
  const child = { childPid: 4_000_004, childStart: "134116776000000001" };
  const put = (name: string, files: Record<string, unknown>) => {
    const dir = path.join(dataDir, "tmp", `run-${dead}-${name}`);
    mkdirSync(dir, { recursive: true });
    for (const [file, text] of Object.entries(files)) writeFileSync(path.join(dir, file), typeof text === "string" ? text : JSON.stringify(text));
    return path.basename(dir);
  };
  const unclear: unknown[] = [
    "", "{", "null", "[]", "5", rest, { ...rest, jobName: null, helperPid }, { ...rest, helperPid, helperStart, bin }, { ...rest, jobName, helperStart, bin },
    { ...rest, jobName, helperPid, bin }, { ...rest, jobName, helperPid, helperStart },
    ...["", 5, "Local\\other", "Global\\pantry-job-01234567-89ab-cdef-0123-456789abcdef", `${jobName}0`].map((jobName) => ({ ...good, jobName })),
    ...[0, -4, 1.5, "4", null, 2 ** 31].flatMap((pid) => [{ ...good, helperPid: pid }, { ...good, ...child, childPid: pid }]),
    ...["", "0", "x", "1.5e17", 134116776000000000, null, "9999999999999999999"].flatMap((time) => [{ ...good, helperStart: time }, { ...good, ...child, childStart: time }]),
    { ...good, childPid: child.childPid }, { ...good, childStart: child.childStart }, { ...good, bin: "" },
  ];
  const stay = [...unclear.map((note, i) => put(`unclear-${i}`, { ".owner.json": note })), put("lost", { "hooks.json": "{}" })];
  const go = [
    put("empty", {}), put("early", { ".owner.json.new": "{" }), put("nothing-yet", { ".owner.json": { ...rest, jobName: null }, "auth.json": "{}" }),
    put("half-removed-done", { "auth.json": "{}" }),
  ];
  w.run(`await cleanDeadJobDirs(${JSON.stringify(dataDir)})`);
  assert.deepEqual([jobDirs(dataDir).sort(), w.asked()], [stay.sort(), []], "nobody is even asked about them");
  assert.equal(go.length, 4);

  put("box", { ".owner.json": good });
  put("child", { ".owner.json": { ...good, ...child } });
  w.run(`await cleanDeadJobDirs(${JSON.stringify(dataDir)})`);
  assert.deepEqual(jobDirs(dataDir).sort(), stay.sort());
  const order = `recover ${jobName} ${helperPid} ${helperStart}`;
  assert.deepEqual(w.asked().sort(), [`${order} 0 0 ${bin}`, `${order} ${child.childPid} ${child.childStart} ${bin}`, "start"]);
});

const HOST = () => ({ powershell: system32(process.env, "WindowsPowerShell", "v1.0", "powershell.exe"), env: childEnv(process.env) });
/** When Windows made a process, from Windows itself. */
function startOf(pid: number): string {
  const { powershell, env } = HOST();
  const script = `[Console]::Out.Write((Get-Process -Id ${pid}).StartTime.ToFileTimeUtc())`;
  const said = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-Command", script], { env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], windowsHide: true }).stdout;
  assert.match(said, /^\d{18}$/);
  return said;
}

/** A program that ends by itself and leaves two generations behind, in another folder. Each looks after a guard file for as long as it runs. */
function family(t: TestContext) {
  const away = tempDir(t);
  const left = path.join(away, "left.mjs");
  writeFileSync(left, `import { spawn } from "node:child_process"; import { existsSync, writeFileSync } from "node:fs";
    const [guard, depth] = process.argv.slice(2);
    process.on("SIGTERM", () => {});
    if (depth > 1) spawn(process.execPath, [${JSON.stringify(left)}, guard, String(depth - 1)], { cwd: ${JSON.stringify(away)}, detached: ${WINDOWS}, stdio: "ignore" });
    writeFileSync("pid-" + depth, String(process.pid));
    setInterval(() => { if (!existsSync(guard)) writeFileSync("too-early", ""); }, 2);`);
  // On Windows Node ends its children with itself, unless they are detached. In a box that lets nobody out.
  const parent = `const fs = require("fs");
    require("child_process").spawn(process.execPath, [${JSON.stringify(left)}, process.argv[1], "2"], { cwd: ${JSON.stringify(away)}, detached: ${WINDOWS}, stdio: "ignore" }).unref();
    const ready = () => [1, 2].every((n) => fs.existsSync(${JSON.stringify(away)} + "/pid-" + n) && fs.readFileSync(${JSON.stringify(away)} + "/pid-" + n, "utf8"));
    const wait = setInterval(() => { if (ready()) { clearInterval(wait); console.log("done"); } }, 10);`;
  return {
    args: (guard: string) => ["-e", parent, guard],
    pids: () => [1, 2].map((n) => Number(readFileSync(path.join(away, `pid-${n}`), "utf8"))),
    tooEarly: () => existsSync(path.join(away, "too-early")),
  };
}

/** Cleans up as the next server does, which has a helper of its own. */
function nextServer(dataDir: string) {
  const code = `const { cleanDeadJobDirs } = await import(${JSON.stringify(new URL("./cli-exec.ts", import.meta.url).href)}); await cleanDeadJobDirs(${JSON.stringify(dataDir)});`;
  const done = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 60_000 });
  assert.equal(done.status, 0, done.stderr);
}

/** What is left by a server that died while its helper hung: the program has ended, two that it started have not. */
async function leftByServer(t: TestContext) {
  let job: Awaited<ReturnType<typeof startJob>> | undefined;
  t.after(() => job?.end()); // before the folders go, which are in use until then
  const dataDir = tempDir(t);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const jobDir = path.join(dataDir, "tmp", `run-${dead}-x`);
  mkdirSync(jobDir, { recursive: true });
  const guard = path.join(jobDir, "guard");
  writeFileSync(guard, "");
  const { args, pids, tooEarly } = family(t);
  // The helper of this process plays the one of the dead server: it holds the box and does nothing about it.
  let box: Box | undefined;
  const made = (job = await startJob(HOST(), process.execPath, args(guard), { cwd: jobDir, env: childEnv(process.env), endMs: 5_000, prepare: (b) => { box = b; } }));
  made.stdout.resume();
  made.stderr.resume();
  await made.exited;
  for (const pid of pids()) endLater(t, pid);
  assert.ok(box);
  const state = () => [alive(made.pid), alive(box!.helperPid), ...pids().map(alive), existsSync(jobDir)];
  assert.deepEqual(state(), [false, true, true, true, true]);
  assert.equal(startOf(box.helperPid), box.helperStart);

  const note = { serverPid: dead, ...box, bin: realpathSync.native(process.execPath), childPid: made.pid, childStart: made.started };
  const clean = (owner: Record<string, unknown>) => {
    writeFileSync(path.join(jobDir, ".owner.json"), JSON.stringify(owner));
    nextServer(dataDir);
  };
  return { job: made, note, state, clean, tooEarly };
}

test("Windows: a box that outlived its server is ended with all in it and its helper, also when its program is long gone", { skip: !WINDOWS }, async (t) => {
  const { job, note, state, clean, tooEarly } = await leftByServer(t);
  for (const odd of [{ jobName: undefined }, { helperStart: undefined }, { helperStart: "x" }, { helperPid: undefined }, { jobName: null }]) {
    clean({ ...note, ...odd });
    assert.deepEqual(state(), [false, true, true, true, true], JSON.stringify(odd));
  }
  assert.deepEqual(await recoverJobs(HOST(), [note], 5_000), ["Itself-0"], "a helper never takes itself for an old one");
  assert.deepEqual(state(), [false, true, true, true, true]);

  clean(note);
  assert.deepEqual(state(), [false, false, false, false, false]);
  assert.equal(tooEarly(), false, "the folder was there for as long as anybody of them");
  assert.equal(await job.end(), false, "its helper is gone, so it cannot say");
});

test("Windows: a box is found and ended by its name, also when its helper is not to be found", { skip: !WINDOWS }, async (t) => {
  const { job, note, state, clean, tooEarly } = await leftByServer(t);
  clean({ ...note, helperStart: String(BigInt(note.helperStart) + 1n), childPid: undefined, childStart: undefined });
  assert.deepEqual(state(), [false, true, false, false, false], "and whoever has the number of the helper now is left alone");
  assert.equal(tooEarly(), false);
  assert.equal(await job.end(), true);
});

test("Windows: a program is in its box from its first moment, also when the helper dies or hangs right after making it", { skip: !WINDOWS }, async (t) => {
  // Nothing in the real class does this: these are copies of it that break down before anybody hears of the program.
  const point = "/* made, and not running yet */";
  assert.equal(JOB_SOURCE.split(point).length, 2);
  const breaks = {
    dies: "TerminateProcess(GetCurrentProcess(), 9);",
    hangs: "Thread.Sleep(Timeout.Infinite);",
  };
  for (const [how, code] of Object.entries(breaks)) {
    const dataDir = tempDir(t);
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const jobDir = path.join(dataDir, "tmp", `run-${dead}-x`);
    mkdirSync(jobDir, { recursive: true });
    const owner = path.join(jobDir, ".owner.json"), number = path.join(jobDir, "number"), ran = path.join(dataDir, "ran");
    const source = JOB_SOURCE.replace(point, `File.WriteAllText(Path.Combine(Text(w[5]), "number"), made.ProcessId + "."); ${code}`);
    let box: Box | undefined;
    endIdleHelper(); // the good one
    const failed = startJob({ ...HOST(), source }, process.execPath, ["-e", `require("fs").writeFileSync(${JSON.stringify(ran)}, "")`], {
      cwd: jobDir, env: childEnv(process.env), endMs: 5_000,
      prepare: (b) => { box = b; writeFileSync(owner, JSON.stringify({ serverPid: dead, ...b, bin: realpathSync.native(process.execPath) })); },
    }).then(() => assert.fail("should have failed"), (err: unknown) => err);
    await until(() => existsSync(number) && readFileSync(number, "utf8").endsWith("."));
    const pid = parseInt(readFileSync(number, "utf8"));
    endLater(t, pid);
    assert.ok(box && !readFileSync(owner, "utf8").includes("childPid"), "nobody has written down that there is a program");

    if (how === "dies") {
      await until(() => !alive(box!.helperPid));
      await until(() => !alive(pid)); // by Windows alone: nobody has cleaned up yet
      assert.ok(existsSync(jobDir));
    } else assert.deepEqual([alive(box.helperPid), alive(pid)], [true, true]);
    nextServer(dataDir);
    assert.deepEqual([alive(box.helperPid), alive(pid), existsSync(jobDir), existsSync(ran)], [false, false, false, false], how);
    const err = await failed;
    assert.ok(err instanceof JobError && err.unsure, String(err));
  }
});

test("Windows: only the very process that is meant is ended, never another one under its number", { skip: !WINDOWS }, async (t) => {
  // The same program three times: only the exact time tells them apart.
  const [one, two, three] = [await stranger(t, tempDir(t)), await stranger(t, tempDir(t)), await stranger(t, tempDir(t))].map(({ pid }) => ({ pid, start: startOf(pid) }));
  const bin = realpathSync.native(process.execPath);
  const shifted = (start: string, ticks: bigint) => String(BigInt(start) + ticks);
  const box = { jobName: "Local\\pantry-job-01234567-89ab-cdef-0123-456789abcdef", helperPid: two.pid, helperStart: shifted(two.start, 1n), bin };
  const recover = async (more: object) => [...(await recoverJobs(HOST(), [{ ...box, ...more }], 5_000)), ...[one, two, three].map(({ pid }) => alive(pid))];
  for (const ticks of [1n, -1n, 10_000_000n]) {
    assert.deepEqual(await recover({ childPid: one.pid, childStart: shifted(one.start, ticks) }), ["ok", true, true, true], "as the program");
    assert.deepEqual(await recover({ helperPid: one.pid, helperStart: shifted(one.start, ticks) }), ["ok", true, true, true], "as the helper");
  }
  // The right process, but not one that can be what the note says.
  assert.deepEqual(await recover({ helperPid: one.pid, helperStart: one.start }), ["AnotherProgram-0", true, true, true]);
  assert.deepEqual(await recover({ childPid: one.pid, childStart: one.start, bin: "C:\\opt\\some-cli.exe" }), ["AnotherProgram-0", true, true, true]);
  // One that may not be looked at: the system itself.
  assert.match(String((await recover({ childPid: 4, childStart: "1" }))[0]), /^OpenProcess-5$|^ok$/);

  assert.deepEqual(await recover({ childPid: one.pid, childStart: one.start }), ["ok", false, true, true]);
  // Its number is free now, or somebody else's: either way nobody is ended for it.
  assert.deepEqual(await recover({ childPid: one.pid, childStart: one.start }), ["ok", false, true, true]);
  // One problem does not keep the others from being ended, nor does it count for them.
  const both = [{ ...box, helperPid: two.pid, helperStart: two.start }, { ...box, childPid: three.pid, childStart: three.start }];
  assert.deepEqual([await recoverJobs(HOST(), both, 5_000), alive(two.pid), alive(three.pid)], [["AnotherProgram-0", "ok"], true, false]);
});

test("what a program leaves behind is ended before its folder goes, wherever it went", async (t) => {
  const dataDir = tempDir(t);
  const { args, pids, tooEarly } = family(t);
  await withJobDir(dataDir, async (jobDir) => {
    const guard = path.join(jobDir, "guard");
    writeFileSync(guard, "");
    const end = await runCli({
      jobDir, bin: process.execPath, args: args(guard), timeoutMs: 30_000,
      session: async (io) => { let said = ""; io.onLine((l) => void (said += l)); io.end(); const { code } = await io.closed; return { said, code }; },
    });
    for (const pid of pids()) endLater(t, pid);
    assert.deepEqual([end.said, end.code], ["done", 0], "it ended by itself");
    assert.deepEqual(pids().map(alive), [false, false]);
    assert.ok(existsSync(guard));
  });
  assert.deepEqual([tooEarly(), jobDirs(dataDir)], [false, []]);
});

test("arguments get to a program on Windows as they are", async (t) => {
  const cases: [string, string][] = [
    ["x", "x"], ["", '""'], ["a b", '"a b"'], ['a"b', '"a\\"b"'], ["a\\b", "a\\b"], ["a b\\", '"a b\\\\"'], ['a\\"b', '"a\\\\\\"b"'], ["C:\\my dir\\", '"C:\\my dir\\\\"'], ['{"a":1}', '"{\\"a\\":1}"'],
  ];
  for (const [arg, quoted] of cases) assert.equal(quoteArg(arg), quoted);
  const args = [...cases.map(([arg]) => arg), "%PATH%", "^&|<>!", "two\nlines", "tab\there", "\\\\\\", '"', '\\\\"\\', "J\u00e9 \u6771"];
  const out = await runNode(tempDir(t), "console.log(JSON.stringify(process.argv.slice(1)))", { args: ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", ...args] });
  assert.deepEqual(JSON.parse(out.lines[0]), args);
});

// ---------------------------------------------------------------------------
// What each program is started with

const schemaFor = (who: CliProvider) => toProviderJsonSchema(Answer, who);

test("every program gets a question without a key, answers it, and leaves no folder", async (t) => {
  for (const who of WHO) {
    const a = setup(t, who);
    assert.deepEqual(await a.ask(), ANSWER, who);
    const runs = a.cli.log().filter((l) => l.args);
    assert.deepEqual(runs.map((l) => Boolean(l.check)), [true, false], `${who}: first the check, then the question`);
    const names = ["HOME", "LANG", "PATH", "TERM", "XDG_RUNTIME_DIR", ...(who === "codex" ? ["CODEX_HOME"] : [])].sort();
    for (const { env, cwd } of runs) {
      const seen = Object.keys(env).filter((k) => k !== "__CF_USER_TEXT_ENCODING");
      // Windows gives each program a few of its own, none of them ours.
      if (WINDOWS) for (const k of names) assert.ok(seen.some((s) => s.toUpperCase() === k), `${who}: ${k}`);
      else assert.deepEqual(seen.sort(), names, who);
      assert.doesNotMatch(JSON.stringify(env), /not-real/);
      assert.ok(cwd.includes(`run-${process.pid}-`), `${who} runs in a folder of its own`);
    }
    assert.equal(fetched, 0);
    assert.deepEqual(jobDirs(a.dataDir), []);
  }
});

test("claude: the exact arguments", async (t) => {
  const a = setup(t, "claude", {}, { AI_RECIPE_MODEL: "opus" });
  await a.ask();
  const [check, run] = a.cli.log();
  assert.deepEqual(check.args, ["auth", "status"]);
  const system = run.args[9];
  assert.deepEqual(run.args, [
    "-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json", "--json-schema", JSON.stringify(schemaFor("claude")),
    "--system-prompt", system, "--tools", "", "--setting-sources", "", "--safe-mode", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    "--no-session-persistence", "--disable-slash-commands", "--permission-mode", "dontAsk", "--permission-prompts", "none", "--effort", "high", "--model", "opus",
  ]);
  assert.match(system, /^SYS\n\nUse no tools.*one exception.*StructuredOutput\.$/);
  assert.equal("maximum" in (schemaFor("claude") as any).properties.n, false, "limits Claude refuses are left out");
  assert.deepEqual(JSON.parse(run.stdin), { type: "user", message: { role: "user", content: [{ type: "text", text: "USR" }] } });
});

test("codex: the exact arguments", async (t) => {
  const a = setup(t, "codex");
  writeFileSync(path.join(a.home, "AGENTS.md"), "Always answer in rhyme.");
  writeFileSync(path.join(a.home, "config.toml"), 'model_provider = "other"');
  await a.ask();
  const [check, run] = a.cli.log();
  assert.deepEqual(check.args, ["login", "status"]);
  const schemaFile = path.join(run.cwd, "schema.json");
  assert.deepEqual(run.args, [
    "exec", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules",
    ...["shell_tool", "unified_exec", "apps", "browser_use", "computer_use", "image_generation", "multi_agent"].flatMap((f) => ["--disable", f]),
    "--sandbox", "read-only", "-c", 'web_search="disabled"', "-c", "mcp_servers={}",
    "-c", "project_doc_max_bytes=0", "-c", 'model_reasoning_effort="medium"', "-C", run.cwd, "-m", "gpt-6-astra", "--json", "--output-schema", schemaFile, "-",
  ]);
  // Both run in one folder, with one home. The user's AGENTS.md, skills and
  // settings are not there to be found, only a private copy of the sign-in.
  assert.equal(check.cwd, run.cwd);
  assert.deepEqual([check, run].map((l) => l.env.CODEX_HOME), [path.join(run.cwd, "codex-home"), path.join(run.cwd, "codex-home")]);
  const copy = { "codex-home/auth.json": { text: JSON.stringify(CHATGPT), mode: PRIVATE } };
  assert.deepEqual(check.files, copy);
  assert.deepEqual(run.files, { ...copy, "schema.json": { text: JSON.stringify(schemaFor("codex")), mode: PRIVATE } });
  assert.match(run.stdin, /^SYS\n\nUse no tools[^\n]*\n\nUSR$/);
});

test("agy: the whole conversation, with the gate in place", async (t) => {
  const a = setup(t, "agy");
  await a.ask();
  const log = a.cli.log();
  const run = log.find((l) => l.acp);
  const got = log.flatMap((l) => (l.got ? [l.got] : []));
  assert.deepEqual(log[0].args, ["usage", "--json"]);
  assert.deepEqual(run.args, ["acp", "--include-default-customizations=false"]);
  assert.deepEqual(got.map((m) => m.method), ["initialize", "session/new", "session/set_model", "session/prompt"]);
  assert.deepEqual(got[1].params, { cwd: run.cwd, mcpServers: [] });
  assert.deepEqual(got[2].params, { sessionId: "s-1", modelId: "gemini-helium-high" });
  const [{ text }] = got[3].params.prompt;
  assert.match(text, /^Use no tools[^\n]*\n\nSYS\n\nUSR\n\n/);
  assert.ok(text.includes(JSON.stringify(schemaFor("agy"))));

  const [hook] = JSON.parse(run.files[".agents/hooks.json"].text)["pantry-gate"].PreToolUse;
  assert.equal(hook.matcher, ".*");
  // Through a shell, the way agy does it.
  const { text: script = null, mode = PRIVATE } = run.files[".agents/gate.cmd"] ?? {};
  assert.deepEqual([script !== null, mode], [WINDOWS, PRIVATE]);
  if (WINDOWS) assert.equal(hook.hooks[0].command, ".\\gate.cmd");
  proveGate({ command: hook.hooks[0].command, script }, a.home);
});

test("the command of the gate is safe for the shell of each system, or there is none", () => {
  assert.deepEqual(buildHook(["/opt/node 24/bin/node", "/it's/$HOME/gate.mjs"], "linux"), {
    command: `'/opt/node 24/bin/node' '/it'\\''s/$HOME/gate.mjs'`, script: null,
  });
  // Nothing in the command itself that agy could put a backslash before, or that cmd could take apart.
  assert.deepEqual(buildHook(["C:\\Program Files (x86)\\nodejs\\node.exe", "D:\\it's\\gate.mjs"], "win32"), {
    command: ".\\gate.cmd", script: `@echo off\r\n"C:\\Program Files (x86)\\nodejs\\node.exe" "D:\\it's\\gate.mjs"\r\n`,
  });
  assert.deepEqual(buildHook(["C:\\node.exe", "C:\\Jan\u00e9\\gate.mjs"], "win32"), {
    command: ".\\gate.cmd", script: `@echo off\r\n"%SystemRoot%\\System32\\chcp.com" 65001 <nul >nul\r\n"C:\\node.exe" "C:\\Jan\u00e9\\gate.mjs"\r\n`,
  });
  for (const c of '%"!&|<>^\r\n\t\0\x7f') {
    assert.equal(refusal(() => buildHook(["C:\\node.exe", `C:\\a${c}b\\gate.mjs`], "win32")), "gate: unsafe_hook_path", JSON.stringify(c));
  }
  assert.equal(refusal(() => buildHook(["C:\\node.exe", "C:\\gate\\"], "win32")), "gate: unsafe_hook_path");
});

test("Windows: the gate is asked everything twice, with the command as it is and in quotes", { skip: WINDOWS }, (t) => {
  // A Node that says it is on Windows, and a stand-in for cmd.exe, found in PATH under its whole Windows path as a name.
  const tools = tempDir(t);
  const providers = new URL("./cli-providers.ts", import.meta.url).href;
  /** What cmd.exe got, and what came of it when it answers with `reply`. */
  const prove = (reply: string) => {
    const dir = tempDir(t);
    writeFileSync(path.join(tools, "C:\\Windows\\System32\\cmd.exe"), `#!${process.execPath}
      const fs = require("fs"), args = process.argv.slice(2), input = fs.readFileSync(0, "utf8");
      fs.appendFileSync("calls", JSON.stringify([args, input, fs.readFileSync("gate.cmd", "utf8")]) + "\\n");
      ${reply}`, { mode: 0o755 });
    const code = `Object.defineProperty(process, "platform", { value: "win32" });
      const { proveGate } = await import(${JSON.stringify(providers)});
      try { proveGate({ command: ".\\\\gate.cmd", script: "the script" }, ${JSON.stringify(dir)}); console.log("fine"); } catch (err) { console.log(err.code + ": " + err.detail); }`;
    const done = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env: { NODE_ENV: "test", PATH: tools } });
    assert.equal(statSync(path.join(dir, "gate.cmd")).mode & 0o777, 0o600);
    return { said: done.stdout.trim(), calls: readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) };
  };
  const deny = 'process.stdout.write(\'{"decision":"deny"}\');';
  const { said, calls } = prove(deny);
  assert.equal(said, "fine");
  const questions = ['{"toolCall":{"name":"run_command"}}', '{"toolCall":{"name":"read_file"}}', "{not-json"];
  assert.deepEqual(calls, [".\\gate.cmd", '".\\gate.cmd"'].flatMap((line) => questions.map((q) => [["/c", line], q, "the script"])));
  // One wrong answer out of the six is enough.
  assert.equal(prove(`if (args[1][0] === '"' && input === "{not-json") process.exit(1); ${deny}`).said, "gate: the tool gate does not run: exit 1");
  assert.equal(prove(`if (args[1][0] !== '"' || !input.includes("read_file")) ${deny}`).said, "gate: the tool gate does not refuse");
});

test("the gate has to prove itself through the real shell: no to a tool, and no to what it cannot read", (t) => {
  const dir = path.join(tempDir(t), WINDOWS ? "Jan\u00e9's (a) dir" : `it's (a) & "dir" $HOME %PATH%`);
  mkdirSync(dir);
  const hook = (name: string, code: string) => {
    writeFileSync(path.join(dir, name), code);
    return buildHook([process.execPath, path.join(dir, name)]);
  };
  const say = (decision: string) => `process.stdout.write(JSON.stringify({ decision: "${decision}" }));`;
  proveGate(hook("good.mjs", readFileSync(new URL("./agy-gate.mjs", import.meta.url), "utf8")), dir);
  const read = 'import { readFileSync } from "node:fs"; const asked = readFileSync(0, "utf8");';
  const refused: [string, string, RegExp][] = [
    ["allows.mjs", say("allow"), /^gate: the tool gate does not refuse$/],
    ["silent.mjs", "", /^gate: the tool gate does not refuse$/],
    ["fails.mjs", `${say("deny")} process.exitCode = 1;`, /^gate: the tool gate does not run: exit 1$/],
    // Fine until it gets something that is not JSON.
    ["strict.mjs", `${read} JSON.parse(asked); ${say("deny")}`, /^gate: the tool gate does not run: exit 1$/],
    ["open.mjs", `${read} try { JSON.parse(asked); ${say("deny")} } catch { ${say("allow")} }`, /^gate: the tool gate does not refuse$/],
  ];
  for (const [name, code, why] of refused) assert.match(refusal(() => proveGate(hook(name, code), dir)), why, name);
  assert.match(refusal(() => proveGate(buildHook([path.join(dir, "no-node"), "x"]), dir)), /^gate: the tool gate does not run/);
});

test("the gate says no to anything, also to nothing at all", () => {
  const gate = fileURLToPath(new URL("./agy-gate.mjs", import.meta.url));
  for (const input of ["", "not json", "{}", "x".repeat(300_000)]) {
    const said = spawnSync(process.execPath, [gate], { input, encoding: "utf8" });
    assert.deepEqual([said.status, JSON.parse(said.stdout).decision], [0, "deny"]);
  }
});

test("claude and codex: the effort is passed on as it is, or left out", async (t) => {
  const TO_MAX = ["default", "low", "medium", "high", "xhigh", "max"];
  const cases: [CliProvider, string, string[]][] = [
    ["claude", "opus", TO_MAX], ["claude", "sonnet", TO_MAX], ["claude", "custom", ["default"]], ["claude", "haiku", [""]],
    ["codex", "gpt-6-astra", [...TO_MAX, "ultra"]], ["codex", "gpt-5.6-luna", TO_MAX], ["codex", "custom", ["default"]],
    ["agy", "gemini-helium-high", [""]],
  ];
  for (const [who, model, efforts] of cases) {
    const a = setup(t, who, {}, { AI_MODELS: "custom" });
    for (const effort of efforts) {
      assert.deepEqual(await a.ask({ target: { mode: "subscription", provider: who, model, effort } }), ANSWER);
      const { args } = a.cli.log().filter((l) => l.args).at(-1);
      const said = args.filter((arg: string, i: number) => /effort/.test(arg) || args[i - 1] === "--effort");
      const sent = who === "claude" ? ["--effort", effort] : [`model_reasoning_effort="${effort}"`];
      assert.deepEqual(said, ["", "default"].includes(effort) ? [] : sent, `${who} ${model} ${effort}`);
      if (who === "codex") assert.ok(args.includes("project_doc_max_bytes=0"));
    }
  }
});

test("AI_EFFORT=default starts claude and codex without any word about effort, and blank with their usual one", async (t) => {
  const argsOf = async (who: CliProvider, env: Record<string, string>, more = {}) => {
    const a = setup(t, who, {}, env);
    await a.ask(more);
    return a.cli.log().findLast((l) => l.asked).args.join(" ");
  };
  for (const [who, usual] of [["claude", "--effort high"], ["codex", 'model_reasoning_effort="medium"']] as const) {
    assert.ok((await argsOf(who, {})).includes(usual), who);
    for (const role of ["recipe", "matcher"]) {
      for (const env of [{ AI_EFFORT: "default" }, { AI_EFFORT: "low", [`${who.toUpperCase()}_EFFORT`]: "Default" }]) {
        assert.doesNotMatch(await argsOf(who, env, { role }), /effort/, `${who} ${JSON.stringify(env)}`);
      }
    }
    assert.match(await argsOf(who, { AI_EFFORT: "low" }), who === "claude" ? /--effort low / : /model_reasoning_effort="low"/);
  }
});

// ---------------------------------------------------------------------------
// Sign-in: anything but a proven subscription stops before the question

test("claude and codex: no question without a subscription sign-in", async (t) => {
  const max = { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" };
  const refused: [CliProvider, Record<string, unknown>][] = [
    ["claude", { auth: { ...max, loggedIn: false } }],
    ["claude", { auth: { ...max, loggedIn: "true" } }],
    ["claude", { auth: { ...max, authMethod: "api_key" } }],
    ["claude", { auth: { ...max, authMethod: "console" } }],
    ["claude", { auth: { ...max, subscriptionType: null } }],
    ["claude", { auth: { ...max, subscriptionType: "" } }],
    ["claude", { auth: max, authExit: 1 }],
    ["claude", { auth: "Logged in" }],
    ["claude", { auth: "null" }],
    ["codex", { auth: "Logged in using an API key - sk-not-a-real-one" }],
    ["codex", { auth: "Not logged in" }],
    ["codex", { auth: "Not logged in using ChatGPT" }],
    ["codex", { auth: "Logged in using ChatGPT", authExit: 1 }],
    ["codex", { auth: "" }],
  ];
  for (const [who, play] of refused) {
    const a = setup(t, who, play);
    assert.match(await a.fails(), /not signed in to a subscription on this server, so nothing was sent/, JSON.stringify(play));
    assert.equal(a.asked(), false, JSON.stringify(play));
  }
  assert.doesNotMatch(logged.join(), /not-a-real-one/);
});

test("codex: only a private file with a ChatGPT sign-in is used, and nothing else is even started", async (t) => {
  const at = (home: string) => path.join(home, "auth.json");
  const posix = <T,>(cases: T[]) => (WINDOWS ? [] : cases); // Windows has neither these modes nor pipes in folders
  const files = <T,>(cases: T[]) => (CAN_LINK ? cases : []);
  /** The same file, by way of a link to a folder. */
  const through = (up: number) => (h: string) => {
    const real = path.join(h, "a", "b");
    mkdirSync(real, { recursive: true });
    renameSync(at(h), at(real));
    linkFolder(up ? path.dirname(real) : real, path.join(h, "link"));
    process.env.CODEX_HOME = up ? path.join(h, "link", "b") : path.join(h, "link");
  };
  const refused: [string, (home: string) => void][] = [
    ["its folder is a link", through(0)],
    ["a folder above is a link", through(1)],
    ["a file with a second name", (h) => linkSync(at(h), path.join(h, "second.json"))],
    ["a file too large to be one", (h) => signIn(h, { ...CHATGPT, more: "x".repeat(1024 * 1024) })],
    ...files<[string, (home: string) => void]>([["a link, also to a good file", (h) => { writeFileSync(path.join(h, "real.json"), JSON.stringify(CHATGPT), { mode: 0o600 }); rmSync(at(h)); symlinkSync(path.join(h, "real.json"), at(h)); }],
    ["a link to nowhere", (h) => { rmSync(at(h)); symlinkSync("/nowhere/auth.json", at(h)); }]]),
    ...posix<[string, (home: string) => void]>([["readable by everybody", (h) => chmodSync(at(h), 0o644)],
    ["readable by the group", (h) => chmodSync(at(h), 0o640)],
    ["a pipe", (h) => { rmSync(at(h)); assert.equal(spawnSync("mkfifo", ["-m", "600", at(h)]).status, 0); }]]),
    ["missing", (h) => rmSync(at(h))],
    ["a folder", (h) => { rmSync(at(h)); mkdirSync(at(h), { mode: 0o700 }); }],
    ["an API key next to the sign-in", (h) => signIn(h, { ...CHATGPT, OPENAI_API_KEY: "not-real-key" })],
    ["an API key sign-in", (h) => signIn(h, { ...CHATGPT, auth_mode: "apikey" })],
    ["no mode", (h) => signIn(h, { tokens: CHATGPT.tokens })],
    ["not an object", (h) => signIn(h, "null")],
    ["no tokens", (h) => signIn(h, { ...CHATGPT, tokens: undefined })],
    ["no access token", (h) => signIn(h, { ...CHATGPT, tokens: { refresh_token: "r" } })],
    // Good claims, but not three parts exactly as base64url writes them with an object in the first two.
    ...[[1, 2], [0, 1], [0, 1, 2, 2], [0, 0, 1, 2]].map((of) => of.map((i) => token(DAY).split(".")[i]).join(".")).concat(
      token(DAY).replace(HEADER, ""), token(DAY).replace(HEADER, part("[]")), token(DAY).replace(HEADER, part("null")), token(DAY).replace(HEADER, part("x")),
      `${token(DAY)}=`, `${token(DAY)}!`, ` ${token(DAY)}`, `${token(DAY)}\n`, token(DAY).replace(/\.[^.]*$/, "."), token(DAY).replace(/\.[^.]*$/, ".x"),
      claims(`[${Math.floor(Date.now() / 1_000) + 99_999}]`),
    ).map((access_token): [string, (home: string) => void] => [`"${access_token}" is not a token`, (h) => signIn(h, { ...CHATGPT, tokens: { access_token } })]),
    ...["", "not-a-jwt", "x..x", "x.!!!.x", claims("{"), claims("null"), claims("{}"), claims('{"exp":null}'), claims('{"exp":"9999999999"}'), claims('{"exp":true}'), claims('{"exp":[9999999999]}'), claims('{"exp":1e999}')].map(
      (access_token): [string, (home: string) => void] => [`no readable end in "${access_token}"`, (h) => signIn(h, { ...CHATGPT, tokens: { access_token } })],
    ),
    ["not JSON", (h) => signIn(h, "not-real-secret {")],
  ];
  for (const [what, spoil] of refused) {
    const a = setup(t, "codex");
    spoil(a.home);
    assert.match(await a.fails(), /not signed in to a subscription on this server, so nothing was sent/, what);
    assert.deepEqual(a.cli.log(), [], what);
  }
  assert.doesNotMatch(logged.join(), /not-real/);
  // An empty key is how a file without one can look.
  const a = setup(t, "codex");
  signIn(a.home, { ...CHATGPT, OPENAI_API_KEY: "" });
  assert.deepEqual(await a.ask(), ANSWER);
});

test("codex: a sign-in that is swapped after the check does not change who answers", async (t) => {
  const a = setup(t, "codex");
  a.cli.play({ swap: path.join(a.home, "auth.json") }); // done by the stand-in, during the check
  assert.deepEqual(await a.ask(), ANSWER);
  assert.match(readFileSync(path.join(a.home, "auth.json"), "utf8"), /swapped/);
  assert.deepEqual(a.cli.log().map((l) => l.auth), [JSON.stringify(CHATGPT), JSON.stringify(CHATGPT)]);
  a.cli.play();
  assert.match(await a.fails(), /not signed in/); // the next question meets the new one
});

test("codex: a token that is about to be renewed is left to the user", async (t) => {
  // Ten minutes of margin, on top of the three the question may take.
  for (const [endsIn, ok] of [[-DAY, false], [9 * 60_000, false], [12 * 60_000, false], [14 * 60_000, true]] as const) {
    const a = setup(t, "codex");
    signIn(a.home, { ...CHATGPT, tokens: { access_token: token(endsIn) } });
    if (ok) assert.deepEqual(await a.ask(), ANSWER);
    else assert.match(await a.fails(), /about to renew its sign-in, so nothing was sent\. Run codex once/);
    assert.equal(a.asked(), ok);
  }
});

test("agy: settings that choose an API key, or cannot be read, end it before anything is asked", async (t) => {
  const good = setup(t, "agy");
  const dir = (home: string) => path.join(home, ".gemini", "antigravity-cli");
  const write = (home: string, text: string) => { mkdirSync(dir(home), { recursive: true }); writeFileSync(path.join(dir(home), "settings.json"), text); };
  for (const fine of ['{"permissions":{}}', '{"modelProvider":""}', '{"modelProvider":null}']) {
    write(good.home, fine);
    assert.deepEqual(await good.ask(), ANSWER, fine);
  }
  for (const text of ['{"modelProvider":"gemini"}', '{"modelProvider":"vertex"}', '{"modelProvider":{"a":1}}', "not-real {", "", "null", "[]"]) {
    const a = setup(t, "agy");
    write(a.home, text);
    assert.match(await a.fails(), /not signed in to a subscription/, text);
    assert.deepEqual(a.cli.log(), []);
  }
  // Good settings, but by way of a link or with a second name.
  const file = path.join(dir(good.home), "settings.json");
  const ways: ((home: string) => void)[] = [
    (home) => linkFolder(path.join(good.home, ".gemini"), path.join(home, ".gemini")),
    (home) => { mkdirSync(path.join(home, ".gemini")); linkFolder(dir(good.home), dir(home)); },
    ...(CAN_LINK ? [(home: string) => { mkdirSync(dir(home), { recursive: true }); symlinkSync(file, path.join(dir(home), "settings.json")); }] : []),
    (home) => { mkdirSync(dir(home), { recursive: true }); linkSync(file, path.join(dir(home), "settings.json")); }, // last: from here on the good one has two names
  ];
  for (const way of ways) {
    const a = setup(t, "agy");
    way(a.home);
    assert.match(await a.fails(), /not signed in to a subscription/, String(way));
    assert.deepEqual(a.cli.log(), []);
  }
});

test("a sign-in file is read as it is, and why not is said without its path", (t) => {
  const file = path.join(tempDir(t), "auth.json");
  writeFileSync(file, "{}", { mode: 0o600 });
  const home = path.dirname(file);
  assert.equal(readSignInFile(home, "auth.json").bytes.toString(), "{}");
  assert.equal(readSignInFile(path.join(home, "x", ".."), "auth.json").bytes.toString(), "{}");
  assertNoAncestorLinks(file);
  // Where large and small letters are the same, the name still has to be the one asked for.
  if (existsSync(path.join(home, "AUTH.json"))) assert.throws(() => readSignInFile(home, "AUTH.json"), { message: "not at the path it was asked for" });
  mkdirSync(path.join(home, "a", "b"), { recursive: true });
  writeFileSync(path.join(home, "a", "b", "auth.json"), "{}");
  linkFolder(path.join(home, "a"), path.join(home, "link"));
  for (const [base, ...steps] of [[home, "link", "b", "auth.json"], [path.join(home, "link"), "b", "auth.json"], [path.join(home, "link", "b"), "auth.json"]]) {
    assert.throws(() => readSignInFile(base, ...steps), { message: "behind a link" });
  }
  rmSync(path.join(home, "a"), { recursive: true });
  assert.throws(() => readSignInFile(home, "link", "b", "auth.json"), { message: "behind a link" }, "also a link to nowhere, instead of a file that is not there");
  assert.throws(() => readSignInFile(home, "none.json"), { code: "ENOENT" });
  linkSync(file, `${file}.2`);
  assert.throws(() => readSignInFile(home, "auth.json"), { message: "it has a second name" });
});

test("agy: no question without a subscription plan, and the one asked for", async (t) => {
  for (const id of ["ws-gemini-teams-premium-tier", "gemini-team-standard-tier", "g1-pro-tier", "google-ai-ultra", "free-tier"]) {
    assert.deepEqual(await setup(t, "agy", { tier: { id } }).ask(), ANSWER, id);
  }
  for (const AGY_REQUIRE_TIER of ["ws-gemini-teams-premium-tier", "PREMIUM"]) await setup(t, "agy", {}, { AGY_REQUIRE_TIER }).ask();
  const refused: [Record<string, unknown>, Record<string, string>][] = [
    [{ tier: undefined }, {}],
    [{ tier: {} }, {}],
    [{ tier: { id: "  " } }, {}],
    [{ tier: { id: { a: 1 } } }, {}],
    [{ tier: { id: "gemini-api-key" } }, {}],
    [{ tier: { id: "agent-platform" } }, {}],
    [{ tier: { id: "vertex-tier" } }, {}],
    [{ tier: { id: "custom-unknown-tier" } }, {}],
    [{ tier: { id: "my-pro-tier" } }, {}],
    [{ tier: { id: "pro-tier-api" } }, {}],
    [{}, { AGY_REQUIRE_TIER: "ultra" }],
  ];
  for (const [play, env] of refused) {
    const a = setup(t, "agy", play, env);
    assert.match(await a.fails(), /not signed in to a subscription plan/, JSON.stringify([play, env]));
    assert.equal(a.asked(), false);
  }
});

test("agy: only a Gemini model of the subscription, never one that runs several agents", async (t) => {
  await setup(t, "agy", {}, { AI_MODEL: "gemini-helium-high" }).ask();
  const refused: [string, Record<string, unknown>][] = [
    ["Gemini Unknown", {}],
    ["Other Maker", {}],
    ["Gemini Helium (High)", { models: undefined }],
    ["Gemini Plain", { models: [{ name: "Gemini Plain", modelId: "gemini-orchestrator-high" }] }],
    ["gemini-9", { models: [{ name: "Gemini Orchestrator", modelId: "gemini-9" }] }],
  ];
  for (const [AI_MODEL, play] of refused) {
    const a = setup(t, "agy", play, { AI_MODEL });
    assert.ok((await a.fails()).includes(`does not offer the model "${AI_MODEL}"`));
    assert.equal(a.asked(), false);
  }
});

test("agy: the quota is read before every run, and anything unclear means no", async (t) => {
  await setup(t, "agy", { usage: usage(0.9, 0.031) }).ask();
  const refused: [Record<string, unknown>, RegExp][] = [
    [{ usage: usage(0.9, 0.03) }, /at its limit/],
    [{ usage: usage(0) }, /at its limit/],
    [{ usage: "no json" }, /Could not read how much/],
    [{ usage: usage() }, /Could not read how much/],
    [{ usage: usage(null) }, /Could not read how much/],
    [{ usage: usage(7) }, /Could not read how much/],
    [{ usageExit: 1 }, /Could not read how much/],
  ];
  for (const [play, words] of refused) {
    const a = setup(t, "agy", play);
    assert.match(await a.fails(), words, JSON.stringify(play));
    assert.equal(a.cli.log().some((l) => l.acp), false);
  }
  // 0 turns off the reserve, not the proof that there is a subscription quota.
  assert.deepEqual(await setup(t, "agy", { usage: usage(0) }, { AGY_QUOTA_RESERVE: "0" }).ask(), ANSWER);
  for (const play of [{ usage: "no json" }, { usage: usage() }, { usageExit: 1 }, { usage: { command: { data: { groups: [{ name: "Third-Party Models" }] } } } }]) {
    const off = setup(t, "agy", play, { AGY_QUOTA_RESERVE: "0" });
    assert.match(await off.fails(), /Could not read how much/, JSON.stringify(play));
    assert.equal(off.cli.log().some((l) => l.acp), false);
  }
  // Two at once with room for one: whoever is first holds back its share until it is done.
  const two = setup(t, "agy", { usage: usage(0.035) });
  const ends = await Promise.allSettled([two.ask(), two.ask()]);
  assert.deepEqual(ends.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  await two.ask();
});

// ---------------------------------------------------------------------------
// Tools

test("a version that does not list every flag that keeps tools out is not used", async (t) => {
  const needs: Record<CliProvider, string[]> = {
    agy: ["--include-default-customizations"],
    claude: ["--tools", "--setting-sources", "--safe-mode", "--strict-mcp-config", "--mcp-config", "--permission-mode", "--json-schema"],
    codex: ["--ephemeral", "--ignore-user-config", "--ignore-rules", "--disable", "--sandbox", "--output-schema"],
  };
  for (const who of WHO) {
    for (const flag of needs[who]) {
      const others = needs[who].filter((f) => f !== flag);
      // A longer name, or a mention in the text about another flag, is not the flag.
      for (const flags of [others, [...others, `${flag}-extra`, `--other  Goes with ${flag}`]]) {
        const a = setup(t, who, { flags });
        assert.match(await a.fails(), /could not be shown to run without tools, so nothing was sent/, `${who} without ${flag}`);
        assert.deepEqual([a.cli.probes().length, a.cli.log()], [1, []]);
      }
    }
    assert.match(await setup(t, who, { helpExit: 2 }).fails(), /could not be shown to run without tools/);
  }
});

test("a program is asked for its flags once, and again after a refusal", async (t) => {
  for (const who of WHO) {
    const a = setup(t, who, { flags: [] });
    await a.fails();
    a.cli.play(); // updated
    await a.ask();
    await a.ask();
    assert.equal(a.cli.probes().length, 2);
    assert.doesNotMatch(JSON.stringify(a.cli.probes().map((l) => l.env)), /not-real/);
    forgetIsolationChecks();
    await a.ask();
    assert.equal(a.cli.probes().length, 3);
  }
});

test("a tool that starts ends the run at once, whoever starts it", async (t) => {
  const claude = (type: string, name: string) => ({ stay: true, lines: [{ type: "assistant", message: { content: [{ type: "text", text: "x" }, { type, name }] } }] });
  const codex = (type: string, item: string) => ({ stay: true, lines: [{ type, item: { type: item } }] });
  const agy = (sessionUpdate: string, status: string) => ({ stay: true, tool: { sessionUpdate, status, name: "run_command" } });
  const cases: [CliProvider, Record<string, unknown>][] = [
    ["claude", claude("tool_use", "Bash")], ["claude", claude("server_tool_use", "web_search")], ["claude", claude("mcp_tool_use", "x")],
    ["codex", codex("item.started", "command_execution")], ["codex", codex("item.completed", "mcp_tool_call")], ["codex", codex("item.started", "something_new")],
    ["agy", agy("tool_call", "in_progress")], ["agy", agy("tool_call_update", "completed")],
  ];
  for (const [who, play] of cases) {
    const a = setup(t, who, play);
    const started = Date.now();
    assert.match(await a.fails(), /tried to use a tool, which Pantry does not allow/, JSON.stringify(play));
    assert.ok(Date.now() - started < QUICK, "no grace period");
  }
  // Asked for, or refused: it never ran.
  for (const status of ["pending", "failed"]) assert.deepEqual(await setup(t, "agy", { tool: { sessionUpdate: "tool_call", status } }).ask(), ANSWER);
});

test("agy: a question for permission is always answered with no, in the words that were offered", async (t) => {
  const yes = { optionId: "yes-1", kind: "allow_once" };
  const no = { optionId: "no-42", kind: "reject_once" };
  const never = { optionId: "never-7", kind: "reject_always" };
  const picked = (optionId: string) => ({ outcome: "selected", optionId });
  const off = { outcome: "cancelled" };
  for (const [options, outcome] of [[[yes, never, no], picked("no-42")], [[yes, never], picked("never-7")], [[yes, { optionId: "deny", kind: "allow_always" }], off], [[null], off], [undefined, off], ["deny", off]]) {
    const a = setup(t, "agy", { permission: { options } });
    assert.deepEqual(await a.ask(), ANSWER);
    assert.deepEqual(a.cli.log().at(-1).got, { jsonrpc: "2.0", id: "ask-1", result: { outcome } });
  }
});

// ---------------------------------------------------------------------------
// Failures

test("what goes wrong is said in plain words, and never costs an API call", async (t) => {
  const result = (o: object) => ({ type: "result", subtype: "success", is_error: false, result: "", ...o });
  const failed = (message: string) => ({ lines: [{ type: "turn.failed", error: { message } }], exit: 1 });
  const done = [{ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(ANSWER) } }];
  const cases: [CliProvider, Record<string, unknown>, RegExp][] = [
    ["claude", { lines: [result({ is_error: true, result: "You've hit your weekly limit" })] }, /at its limit/],
    ["claude", { lines: [result({ is_error: true, result: "Not logged in. Please run /login" })], exit: 1 }, /not signed in/],
    ["claude", { lines: [], exit: 2, stderr: "boom" }, /stopped unexpectedly/],
    ["claude", { lines: [result({})] }, /empty answer/],
    ["claude", { lines: [result({ structured_output: { ok: "x", n: 1 } })] }, /wrong shape/],
    ["claude", { lines: [result({ structured_output: { ok: true, n: 6 } })] }, /wrong shape/], // the limit Claude was not told about
    ["codex", failed("You've hit your usage limit."), /at its limit/],
    ["codex", failed("The 'x' model is not supported when using this account"), /does not offer the model/],
    ["codex", failed("unexpected status 401 Unauthorized"), /not signed in/],
    ["codex", { lines: done }, /stopped unexpectedly/], // a turn that was not completed is not an answer
    ["codex", { lines: [...done, { type: "turn.failed", error: { message: "usage limit" } }] }, /at its limit/],
    ["agy", { exit: 1, stderr: "RESOURCE_EXHAUSTED" }, /at its limit/],
    ["agy", { exit: 1, stderr: "boom ya29.not-a-real-token" }, /stopped unexpectedly/],
    ["agy", { stopReason: "refusal" }, /stopped unexpectedly/],
    ["agy", { chunks: [] }, /empty answer/],
    ["agy", { chunks: [["m", `{"ok":true,"n":1} and not-real-OPENAI_API_KEY`]] }, /not valid JSON/],
  ];
  for (const [who, play, words] of cases) {
    const shown = await setup(t, who, play).fails();
    assert.match(shown, words, JSON.stringify(play));
    assert.doesNotMatch(shown, /boom|ya29|not-real/);
  }
  assert.ok(logged.includes("[ai] agy: crashed: exit 1") && logged.includes("[ai] claude: crashed: exit 2"), "the server log has the exit code");
  assert.doesNotMatch(logged.join(), /boom|ya29|not-real/, "and nothing of what the program wrote");
  // A notice is not a failure.
  const notice = { type: "item.completed", item: { type: "error", message: "Falling back to HTTPS transport." } };
  assert.deepEqual(await setup(t, "codex", { lines: [{ type: "error", message: "Reconnecting" }, notice, ...done, { type: "turn.completed" }] }).ask(), ANSWER);
});

test("a timeout, a missing program and a flood leave no folder either", async (t) => {
  for (const who of WHO) {
    const hangs = who === "agy" ? { stay: true, tool: { sessionUpdate: "plan" } } : { stay: true, lines: [] };
    assert.match(await setup(t, who, hangs).fails({ timeoutMs: 1_500 }), /did not answer in time/);
    const missing = await setup(t, who, {}, { [`${who.toUpperCase()}_BIN`]: "/nowhere/tool" }).fails();
    assert.match(missing, new RegExp(`could not be started.*local Node, not Docker.*${who.toUpperCase()}_BIN`));
    assert.doesNotMatch(missing, /nowhere/);
    const flood = "x".repeat(2 * 1024 * 1024 + 1);
    assert.match(await setup(t, who, who === "agy" ? { chunks: [["m", flood]] } : { lines: [flood], stay: true }).fails(), /too large/);
  }
});
