// For tests only: stand-ins for agy, claude and codex. Small Node programs
// written into a temp folder. No real CLI, account or network is involved.
// On Windows they are installed as npm would: a script, and a .cmd file to it.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const WINDOWS = process.platform === "win32";
/** Windows has no such modes: there every file of the user reads as this. */
export const PRIVATE = WINDOWS ? 0o666 : 0o600;

/** What every program needs to start. Read here, before a test replaces process.env. */
export const BASE_ENV = Object.fromEntries(
  ["PATH", ...(WINDOWS ? ["SystemRoot", "COMSPEC", "PATHEXT", "TEMP", "TMP"] : [])].map((k) => [k, process.env[k] ?? ""]),
);

/** Its real path: the temp folder of macOS is behind a link, and that of Windows can have a short name. @param {string} name */
export const makeTempDir = (name) => realpathSync.native(mkdtempSync(path.join(tmpdir(), `pantry-${name}-`)));
/** @param {string} dir */
export const removeTempDir = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }); // Windows lets go of a file a moment late

/** The .cmd file that npm writes for a Node program. @param {string} script Its path from the folder of the file, with backslashes. */
export const npmShim = (script) =>
  [
    "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${script}" %*`, "",
  ].join("\r\n");

/** Runs inside the stand-in. It writes down how it was called, then plays its part as `play` (set by the test) says. */
const HEAD = `
const fs = require("node:fs"), path = require("node:path"), args = process.argv.slice(2);
const play = JSON.parse(fs.readFileSync(path.join(HERE, "play.json"), "utf8"));
const note = (o) => fs.appendFileSync(path.join(HERE, "log.jsonl"), JSON.stringify(o) + "\\n");
const say = (o) => process.stdout.write((typeof o === "string" ? o : JSON.stringify(o)) + "\\n");
const files = {};
for (const f of fs.readdirSync(".", { recursive: true, withFileTypes: true })) {
  if (!f.isFile() || f.name.startsWith(".owner.json")) continue;
  const p = path.join(f.parentPath, f.name);
  files[path.relative(".", p).split(path.sep).join("/")] = { text: fs.readFileSync(p, "utf8"), mode: fs.statSync(p).mode & 0o777 };
}
const stay = () => setInterval(() => {}, 1000);
const called = { args, env: process.env, cwd: process.cwd(), files };
const home = process.env.CODEX_HOME;
`;

/** Every program: its help text, which lists the flags it knows. */
const HELP = `
if (args.at(-1) === "--help") {
  note({ ...called, probe: true });
  (play.helpOnStderr ? process.stderr : process.stdout).write("Options:\\n" + play.flags.map((f) => "  " + f + "  What it does\\n").join(""));
  process.exit(play.helpExit || 0);
}`;

/** claude and codex: the sign-in check, or one question on stdin and a list of events back. */
const ONE_SHOT = `
let stdin = "";
process.stdin.setEncoding("utf8").on("data", (d) => { stdin += d; }).on("end", () => {
  if (["auth", "login"].includes(args[0])) {
    if (home && fs.existsSync(home + "/auth.json")) called.auth = fs.readFileSync(home + "/auth.json", "utf8");
    note({ ...called, check: true });
    if (play.swap) fs.writeFileSync(play.swap, '{"auth_mode":"apikey","OPENAI_API_KEY":"swapped"}');
    say(play.auth); process.exitCode = play.authExit || 0; return;
  }
  if (home) called.auth = fs.readFileSync(home + "/auth.json", "utf8");
  note({ ...called, stdin, asked: true });
  process.stderr.write(play.stderr || "");
  play.lines.forEach(say);
  if (play.stay) stay(); else process.exitCode = play.exit || 0;
});`;

const AGY = `
if (args[0] === "usage") {
  note({ ...called, check: true }); say(play.usage); process.exitCode = play.usageExit || 0;
} else {
  note({ ...called, acp: true });
  const reply = (id, result) => say({ jsonrpc: "2.0", id, result });
  const update = (u) => say({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: u } });
  let promptId;
  const answer = () => {
    for (const [messageId, text] of play.chunks) update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
    reply(promptId, { stopReason: play.stopReason || "end_turn" });
  };
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const m = JSON.parse(line);
    note({ got: m, asked: m.method === "session/prompt" });
    if (m.method === "initialize") reply(m.id, { protocolVersion: 1 });
    if (m.method === "session/new") reply(m.id, { sessionId: "s-1", models: { availableModels: play.models }, _meta: { antigravity: { tier: play.tier } } });
    if (m.method === "session/set_model") reply(m.id, {});
    if (m.method === "session/prompt") {
      promptId = m.id;
      if (play.exit) { process.stderr.write(play.stderr); process.exit(play.exit); }
      if (play.tool) { update(play.tool); if (play.stay) return; }
      if (play.permission) say({ jsonrpc: "2.0", id: "ask-1", method: "session/request_permission", params: play.permission });
      else answer();
    }
    if (m.id === "ask-1" && m.result) answer();
  });
}`;

export const usage = (...left) => ({
  command: { data: { groups: [{ name: "Gemini Models", buckets: left.map((remaining_fraction) => ({ remaining_fraction })) }, { name: "Third-Party Models" }] } },
});

/** What a well-behaved run looks like, for each program. `answer` is what it says. */
const GOOD = {
  agy: (answer) => ({
    usage: usage(0.9, 0.5),
    flags: ["--include-default-customizations", "--stdio"],
    helpOnStderr: true,
    tier: { id: "ws-gemini-teams-premium-tier" },
    models: [
      { name: "Gemini Helium (High)", modelId: "gemini-helium-high" },
      { name: "Gemini Neon (Medium)", modelId: "gemini-neon-medium" },
      { name: "Other Maker", modelId: "other-1" },
    ],
    chunks: [["m1", "Let me think."], ["m2", "```json\n"], ["m2", `${JSON.stringify(answer)}\n\`\`\``], ["m3", " "]],
  }),
  claude: (answer) => ({
    flags: ["--tools <tools...>", "--setting-sources <s>", "--safe-mode", "--strict-mcp-config", "--mcp-config <c>", "--permission-mode <m>", "--json-schema <s>"],
    auth: { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", email: "owner@example.com" },
    lines: [
      { type: "system", subtype: "init" },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "StructuredOutput", input: answer }] } },
      { type: "result", subtype: "success", is_error: false, result: "", structured_output: answer },
    ],
  }),
  codex: (answer) => ({
    flags: ["    --ephemeral", "    --ignore-user-config", "    --ignore-rules", "    --disable <FEATURE>", "-s, --sandbox <MODE>", "    --output-schema <FILE>"],
    auth: "Logged in using ChatGPT",
    lines: [
      { type: "thread.started" },
      { type: "item.completed", item: { type: "reasoning", text: "hm" } },
      { type: "item.completed", item: { type: "agent_message", text: "Working on it." } },
      { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(answer) } },
      { type: "turn.completed" },
    ],
  }),
};

/**
 * Writes the stand-in for `name` into `dir`. play(o) changes what the next run
 * does. log() lists what was seen so far, but for the requests for its help text,
 * which are in probes().
 * @param {string} dir
 * @param {"agy" | "claude" | "codex"} name
 * @param {unknown} answer
 * @param {NodeJS.Platform} [platform]
 */
export function cliStub(dir, name, answer, platform = process.platform) {
  const logFile = path.join(dir, "log.jsonl");
  const program = `const HERE = ${JSON.stringify(dir)};${HEAD}${HELP}${name === "agy" ? AGY : ONE_SHOT}`;
  let bin = path.join(dir, name);
  if (platform === "win32") {
    bin += ".cmd";
    mkdirSync(path.join(dir, "node_modules", name), { recursive: true });
    writeFileSync(path.join(dir, "node_modules", name, "cli.mjs"), `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\n${program}`);
    writeFileSync(bin, npmShim(`node_modules\\${name}\\cli.mjs`));
  } else writeFileSync(bin, `#!${process.execPath}\n${program}`, { mode: 0o755 });
  /** @param {Record<string, unknown>} [o] */
  const play = (o = {}) => writeFileSync(path.join(dir, "play.json"), JSON.stringify({ ...GOOD[name](answer), ...o }));
  play();
  /** @returns {any[]} */
  const all = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  return { bin, play, log: () => all().filter((l) => !l.probe), probes: () => all().filter((l) => l.probe) };
}

/** @param {string} dataDir @returns {string[]} */
export const jobDirs = (dataDir) => {
  try {
    return readdirSync(path.join(dataDir, "tmp"));
  } catch {
    return [];
  }
};
