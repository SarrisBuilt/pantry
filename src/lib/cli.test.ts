// The subscription CLIs against stand-ins: no real CLI, no account, no bill.
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { generateStructuredJson, toProviderJsonSchema } from "./ai.ts";
import { CliError, childEnv, cleanDeadJobDirs, killGroup, runCli, withJobDir } from "./cli-exec.ts";
import { forgetIsolationChecks, type CliProvider } from "./cli-providers.ts";
import { cliStub, jobDirs, usage } from "./test-cli-stubs.mjs";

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
  const dir = mkdtempSync(path.join(tmpdir(), "pantry-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** One provider with its stand-in, every API key set as well, and an environment of its own. */
function setup(t: TestContext, who: CliProvider, play: Record<string, unknown> = {}, env: Record<string, string> = {}) {
  const home = tempDir(t);
  const dataDir = tempDir(t);
  const cli = cliStub(tempDir(t), who, ANSWER);
  cli.play(play);
  if (who === "codex") signIn(home);
  process.env = {
    NODE_ENV: "test", PATH: saved.PATH, HOME: home, LANG: "C", TERM: "dumb", XDG_RUNTIME_DIR: home, CODEX_HOME: home, NODE_OPTIONS: "",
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
const codeOf = async (p: Promise<unknown>) => {
  const err = await p.then(() => assert.fail("should have failed"), (e: unknown) => e);
  assert.ok(err instanceof CliError, String(err));
  return err.code;
};

test("only the listed variables reach a program", () => {
  const kept = { HOME: "h", PATH: "p", USER: "u", LOGNAME: "l", LANG: "c", TERM: "t", TMPDIR: "t", XDG_CONFIG_HOME: "1", XDG_DATA_HOME: "2", XDG_CACHE_HOME: "3", XDG_STATE_HOME: "4", XDG_RUNTIME_DIR: "5" };
  const base = { NODE_ENV: "test", NODE_OPTIONS: "n", CODEX_HOME: "c", ...SECRETS, ...kept } as NodeJS.ProcessEnv;
  assert.deepEqual(childEnv(base), kept);
});

test("a run has a private folder, whole lines and the end of stderr, and leaves nothing behind", async (t) => {
  const dataDir = tempDir(t);
  const code = "console.log(process.cwd(), require('fs').statSync('.').mode & 0o777); process.stdout.write('one\\ntw'); setTimeout(() => { process.stdout.write('o\\nlast'); process.stderr.write('x'.repeat(20000) + 'END'); process.exitCode = 3; }, 30)";
  const out = await runNode(dataDir, code);
  const [dir, mode] = out.lines.shift().split(" ");
  assert.deepEqual([out.lines, out.code, out.stderr.length], [["one", "two", "last"], 3, 8192]);
  assert.match(out.stderr, /END$/);
  assert.match(path.relative(dataDir, dir), new RegExp(`^tmp/run-${process.pid}-[0-9a-f-]{36}$`));
  assert.equal(Number(mode), 0o700);
  assert.deepEqual(jobDirs(dataDir), []);
});

test("too much output ends the run at once, while it is still being written", async (t) => {
  const dataDir = tempDir(t);
  const started = Date.now();
  const flood = "process.on('SIGTERM', () => {}); const go = () => { while (process.stdout.write('x'.repeat(65536))); process.stdout.once('drain', go); }; go()";
  assert.equal(await codeOf(runNode(dataDir, flood)), "too_large");
  assert.ok(Date.now() - started < 2_500, "no grace period for this one");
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
      timeoutMs: how === "timeout" ? 1_000 : 20_000,
      session: async (io) => {
        io.onLine((l) => void (pid = Number(l)));
        return (await io.closed).code;
      },
    });
    if (how === "ends") assert.equal(await run, 0);
    else assert.equal(await codeOf(run), "timeout");
    assert.ok(pid > 0);
    assert.equal(alive(pid), false, `${how}: ${pid} is still there`);
    assert.deepEqual(jobDirs(dataDir), []);
  }
  assert.equal(await killGroup(process.pid), true); // not a group of ours: nothing is sent
});

test("folders of dead servers go, those of living ones stay", async (t) => {
  const dataDir = tempDir(t);
  await cleanDeadJobDirs(dataDir); // no folder yet
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const keep = [`run-${process.pid}-a`, "run-1-b", "run-0-c", "run-x-d", "something-else"];
  for (const d of [...keep, `run-${dead}-e`]) mkdirSync(path.join(dataDir, "tmp", d), { recursive: true });
  await cleanDeadJobDirs(dataDir);
  assert.deepEqual(jobDirs(dataDir).sort(), keep.sort());
});

const LINUX = existsSync("/proc/self/stat");

test("what a killed server left running is ended by the next one", { skip: !LINUX }, async (t) => {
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
  const owner = JSON.parse(readFileSync(file, "utf8"));
  t.after(() => { if (alive(owner.childPid)) process.kill(owner.childPid, "SIGKILL"); });
  assert.deepEqual([owner.serverPid, owner.bin, statSync(file).mode & 0o777], [server.pid, cli.bin, 0o600]);

  await cleanDeadJobDirs(dataDir);
  assert.ok(alive(owner.childPid) && existsSync(file), "its server is still running");
  server.kill("SIGKILL");
  await gone;
  assert.ok(alive(owner.childPid), "nobody was left to stop it");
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
      assert.deepEqual(Object.keys(env).filter((k) => k !== "__CF_USER_TEXT_ENCODING").sort(), names, who);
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
  const copy = { "codex-home/auth.json": { text: JSON.stringify(CHATGPT), mode: 0o600 } };
  assert.deepEqual(check.files, copy);
  assert.deepEqual(run.files, { ...copy, "schema.json": { text: JSON.stringify(schemaFor("codex")), mode: 0o600 } });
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
  // Run it the way agy does, through a shell.
  const said = spawnSync("sh", ["-c", hook.hooks[0].command], { input: '{"toolCall":{"name":"read_file"}}', encoding: "utf8" });
  assert.deepEqual([said.status, JSON.parse(said.stdout).decision], [0, "deny"]);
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
  const refused: [string, (home: string) => void][] = [
    ["a link, also to a good file", (h) => { writeFileSync(path.join(h, "real.json"), JSON.stringify(CHATGPT), { mode: 0o600 }); rmSync(at(h)); symlinkSync(path.join(h, "real.json"), at(h)); }],
    ["a link to nowhere", (h) => { rmSync(at(h)); symlinkSync("/nowhere/auth.json", at(h)); }],
    ["readable by everybody", (h) => chmodSync(at(h), 0o644)],
    ["readable by the group", (h) => chmodSync(at(h), 0o640)],
    ["missing", (h) => rmSync(at(h))],
    ["a folder", (h) => { rmSync(at(h)); mkdirSync(at(h), { mode: 0o700 }); }],
    ["a pipe", (h) => { rmSync(at(h)); assert.equal(spawnSync("mkfifo", ["-m", "600", at(h)]).status, 0); }],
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
  const linked = setup(t, "agy");
  mkdirSync(dir(linked.home), { recursive: true });
  symlinkSync(path.join(dir(good.home), "settings.json"), path.join(dir(linked.home), "settings.json"));
  assert.match(await linked.fails(), /not signed in to a subscription/);
  assert.deepEqual(linked.cli.log(), []);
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
    assert.ok(Date.now() - started < 2_500, "no grace period");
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
