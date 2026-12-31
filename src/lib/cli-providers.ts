// The AI providers that are programs on this machine, signed in to a
// subscription: agy, claude and codex. Each is asked one question, without any
// key and without tools. Before the question is sent the program has to prove
// that it can run without tools and that its sign-in is a subscription. Whatever
// cannot be read counts as a no, and a tool that starts anyway ends the run.
import { fileURLToPath } from "node:url";
import { resolveDataDir } from "./browser-lock.mjs";
import {
  assertNoAncestorLinks, childEnv, CliError, nameOf, NO_JOB, reasonOf, runCli, sameCanonicalPath, system32, UNSUPPORTED_SHIM, withJobDir,
  type CliEnd, type CliErrorCode, type CliIo, type CliRun,
} from "./cli-exec.ts";

// Loaded this way for the reason given in cli-exec.ts.
const { spawnSync } = process.getBuiltinModule("node:child_process");
const { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } = process.getBuiltinModule("node:fs");
const { homedir } = process.getBuiltinModule("node:os");
const path = process.getBuiltinModule("node:path");

export type CliProvider = "agy" | "claude" | "codex";
export type CliSettings = {
  provider: CliProvider;
  label: string;
  bin: string;
  /** agy only: the share of the quota that is never used, and a plan name to insist on. */
  quotaReserve: number;
  requireTier: string;
};
/** `effort`: blank leaves it to the program. */
type Question = { cli: CliSettings; model: string; effort: string; system: string; user: string; schema: Record<string, unknown>; timeoutMs: number };

/** agy models that hand the work to several agents, which means tools. */
export const ORCHESTRATOR = /orchestrator/i;

// The path is the one of the source file, also in Next's build, and `npm start`
// runs from the source folder. If it were ever wrong, installGate refuses.
const GATE = path.join(path.dirname(fileURLToPath(import.meta.url)), "agy-gate.mjs");
const CHECK_TIMEOUT_MS = 15_000;
/** The longest any caller gives a run. */
export const MAX_RUN_MS = 280_000;
/** The share of the agy quota that one running job is taken to use. */
const HELD_PER_JOB = 0.01;

const NO_TOOLS = "Use no tools, commands, scripts or file reads. Everything you need is in this message.";

// ---------------------------------------------------------------------------
// Errors

const binSetting = (cli: CliSettings) => `${cli.provider.toUpperCase()}_BIN`;

/** What the user is told. The program's own words are only sorted into one of these, and neither shown nor logged. */
const MESSAGES: Record<CliErrorCode, (cli: CliSettings, model: string, detail: string) => string> = {
  auth: (c) => `${c.label} is not signed in to a subscription on this server, so nothing was sent. Sign in there without an API key, then try again.`,
  renew: (c) => `${c.label} is about to renew its sign-in, so nothing was sent. Run ${c.provider} once on this server, or sign in again, then try again.`,
  tier: (c) => `${c.label} is not signed in to a subscription plan that Pantry may use, so nothing was sent. Check its sign-in, and AGY_REQUIRE_TIER in .env.`,
  quota: (c) => `The subscription behind ${c.label} is at its limit for now. Try again after it resets.`,
  quota_unknown: () => "Could not read how much of the subscription is left, so nothing was sent. Try again, or see AGY_QUOTA_RESERVE in .env.",
  model: (c, model) => `${c.label} does not offer the model "${model}" on this subscription. Pick another one in Stores & settings.`,
  gate: (c) => `${c.label} could not be shown to run without tools, so nothing was sent. Update it, then try again. The server log says why.`,
  policy: (c) => `${c.label} tried to use a tool, which Pantry does not allow, so the run was stopped.`,
  not_found: (c, _model, detail) =>
    detail === UNSUPPORTED_SHIM
      ? `${c.label} is installed as a .cmd or .bat file that Pantry does not know, so it was not started. Set ${binSetting(c)} in .env to the full path of its .exe, or of its Node script (.js, .mjs or .cjs).`
      : `${c.label} could not be started. Install it on the machine that runs Pantry (local Node, not Docker), or set ${binSetting(c)} in .env.`,
  timeout: (c) => `${c.label} did not answer in time and was stopped. Try again.`,
  too_large: (c) => `${c.label} sent an answer that was too large.`,
  crashed: (c, _model, detail) =>
    detail.startsWith(NO_JOB)
      ? `${c.label} was not started: Windows PowerShell, which keeps it and all it starts under control, did not do its part. The server log says why.`
      : `${c.label} stopped unexpectedly. The server log has its exit code. Run ${c.provider} by hand on this server to see more.`,
};
export const cliMessage = ({ code, detail }: Pick<CliError, "code" | "detail">, cli: CliSettings, model: string) => MESSAGES[code](cli, model, detail);

/** Which of the errors above a program's own words mean. */
function classify(text: string): CliErrorCode {
  if (/quota|resource.?exhausted|rate.?limit|too many requests|\b429\b|usage limit|hit your [\w -]*limit|spending limit|out of credits/i.test(text)) return "quota";
  if (/unauthenticated|unauthorized|not (?:logged|signed) in|(?:log|sign).?in (?:is )?required|run \/login|\b401\b|invalid_grant/i.test(text)) return "auth";
  if (/model\b.{0,120}(?:not (?:exist|found|supported|available)|no access)/i.test(text)) return "model";
  return "crashed";
}
const ended = ({ code, stderr }: CliEnd, said = "") => new CliError(classify(`${said}\n${stderr}`), `exit ${code}`);

/* eslint-disable @typescript-eslint/no-explicit-any -- what the programs print is read field by field, and anything may be missing */
/** One line of output as an object. Anything else a program prints is not for us. */
function event(line: string): any {
  try {
    const e = JSON.parse(line);
    return e !== null && typeof e === "object" ? e : {};
  } catch {
    return {};
  }
}

/** Runs the program of one question, always in the same job folder. */
type Run = <T>(o: Pick<CliRun<T>, "args" | "session" | "extraEnv"> & { maxMs?: number }) => Promise<T>;
type Job = { run: Run; jobDir: string };

function runner(cli: CliSettings, jobDir: string, deadline: number): Run {
  return ({ maxMs = Infinity, ...run }) => {
    const left = Math.ceil(deadline - performance.now());
    if (left <= 0) throw new CliError("timeout");
    return runCli({ jobDir, bin: cli.bin, timeoutMs: Math.min(left, maxMs), ...run });
  };
}

/** Runs a command that only reports something. Resolves to all it said and how it ended. */
const report = (run: Run, args: string[], extraEnv?: Record<string, string>) =>
  run({
    args,
    extraEnv,
    maxMs: CHECK_TIMEOUT_MS,
    async session(io) {
      let out = "";
      io.onLine((line) => void (out += `${line}\n`));
      io.end();
      const end = await io.closed; // first: until then `out` is still growing
      return { out, ...end };
    },
  });

/** What keeps tools and personal settings out, by program. A version without one of these is not used. */
const ISOLATION: Record<CliProvider, { help: string[]; flags: string[] }> = {
  agy: { help: ["acp", "--help"], flags: ["--include-default-customizations"] },
  claude: {
    help: ["--help"],
    flags: ["--tools", "--setting-sources", "--safe-mode", "--strict-mcp-config", "--mcp-config", "--permission-mode", "--json-schema"],
  },
  codex: {
    help: ["exec", "--help"],
    flags: ["--ephemeral", "--ignore-user-config", "--ignore-rules", "--disable", "--sandbox", "--output-schema"],
  },
};
/** Programs that listed all of them, so that each is asked once. A refusal is not kept: an update can fix it. */
const isolated = new Set<string>();
export const forgetIsolationChecks = () => isolated.clear();
const programOf = (cli: CliSettings) => `${cli.provider} ${cli.bin}`;

/** Reads the program's own help, which costs nothing, for the flags Pantry relies on. */
async function checkIsolation(cli: CliSettings, run: Run) {
  const known = programOf(cli);
  if (isolated.has(known)) return;
  const { help, flags } = ISOLATION[cli.provider];
  const { out, stderr, code } = await report(run, help);
  // Only where a flag is listed, at the start of a line. Named in the text about another one does not count.
  const listed = new Set([...`${out}\n${stderr}`.matchAll(/^ {0,8}(?:-\w, +)?(--[\w-]+)/gm)].map((m) => m[1]));
  const missing = flags.filter((flag) => !listed.has(flag));
  if (code !== 0 || missing.length) throw new CliError("gate", `${help.join(" ")}: exit ${code}, missing ${missing.join(", ") || "nothing"}`);
  isolated.add(known);
}

/** Where the user's own files are, also on Windows, where HOME is usually not set. */
export const homeOf = (env: NodeJS.ProcessEnv = process.env) =>
  env.HOME || env.USERPROFILE || (env.HOMEDRIVE && env.HOMEPATH ? env.HOMEDRIVE + env.HOMEPATH : "") || homedir();

const MAX_SIGN_IN = 1024n * 1024n;
/** Which file it is. Windows gives the volume in 32 bits for an open file and may give more for one by name. */
const idOf = ({ dev, ino }: { dev: bigint; ino: bigint }) => `${process.platform === "win32" ? BigInt.asUintN(32, dev) : dev} ${ino}`;

/**
 * Reads a file that says how a program is signed in, `steps` below the folder
 * `base`. Never through a link, at any step of the way there from the top, and
 * never one that is not a plain file or has a second name.
 */
export function readSignInFile(base: string, ...steps: string[]) {
  const refuse = (why: string): never => {
    throw new Error(why);
  };
  const file = path.join(base, ...steps);
  assertNoAncestorLinks(file);
  const named = lstatSync(file, { bigint: true });
  if (!named.isFile()) refuse("not a regular file");
  // The base may be written in another way on Windows, such as with a short name.
  // Below it, each name has to be exactly the one asked for.
  if (!sameCanonicalPath(realpathSync.native(file), path.join(realpathSync.native(base), ...steps))) refuse("not at the path it was asked for");
  // One open file from check to read, so that it cannot be swapped in between.
  // Windows has neither flag.
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || idOf(stat) !== idOf(named)) refuse("it was swapped");
    if (stat.nlink !== 1n) refuse("it has a second name");
    if (stat.size > MAX_SIGN_IN) refuse("too large");
    return { stat, bytes: readFileSync(fd) };
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// agy: the Agent Client Protocol, JSON-RPC over stdin and stdout

/** `command` is for agy's hook file. `script`, only on Windows, is what gate.cmd next to that file has to hold. */
type Hook = { command: string; script: string | null };

/**
 * agy hands the command to a shell: `sh -c`, or on Windows `cmd /c`. There it may
 * put a backslash before each quote on the way, which breaks a command that has
 * any. So that one has neither quotes nor spaces, and a file has the rest. What
 * cmd would read as more than a letter even inside quotes is refused.
 */
export function buildHook(parts: string[], platform: NodeJS.Platform = process.platform): Hook {
  if (platform !== "win32") return { command: parts.map((p) => `'${p.replaceAll("'", `'\\''`)}'`).join(" "), script: null };
  if (parts.some((p) => /[%"!&|<>^\p{Cc}]|\\$/u.test(p))) throw new CliError("gate", "unsafe_hook_path");
  const line = parts.map((p) => `"${p}"`).join(" ");
  // Without this, cmd reads other letters as the system's old code page has them.
  const utf8 = /[^\x20-\x7e]/.test(line) ? '"%SystemRoot%\\System32\\chcp.com" 65001 <nul >nul\r\n' : "";
  return { command: ".\\gate.cmd", script: `@echo off\r\n${utf8}${line}\r\n` };
}

/**
 * Puts the script in `dir`, where agy runs its hooks, and runs the very command
 * agy is given, the way agy runs it: on Windows also with quotes around it, the
 * other way it may arrive there. It has to say no to every tool, and to a question
 * it cannot read.
 */
export function proveGate({ command, script }: Hook, dir: string) {
  if (script !== null) writeFileSync(path.join(dir, "gate.cmd"), script, { mode: 0o600 });
  const [shell, flag] = process.platform === "win32" ? [system32(process.env, "cmd.exe"), "/c"] : ["/bin/sh", "-c"];
  for (const line of script === null ? [command] : [command, `"${command}"`]) {
    for (const input of ['{"toolCall":{"name":"run_command"}}', '{"toolCall":{"name":"read_file"}}', "{not-json"]) {
      const said = spawnSync(shell, [flag, line], {
        cwd: dir, env: childEnv(process.env), input, encoding: "utf8", timeout: 10_000, windowsHide: true,
        windowsVerbatimArguments: true, // Windows only. Else Node puts a backslash before each quote as well.
      });
      if (said.error || said.status !== 0) throw new CliError("gate", `the tool gate does not run: ${said.error ? reasonOf(said.error) : `exit ${said.status}`}`);
      if (event(said.stdout).decision !== "deny") throw new CliError("gate", "the tool gate does not refuse");
    }
  }
}
let gateWorks = false;

/**
 * agy ignores a hook that does not run, so the hook has to prove itself before
 * anything relies on it: once, or where it is a file of this job, in every job.
 */
function installGate(jobDir: string) {
  const dir = path.join(jobDir, ".agents");
  mkdirSync(dir, { mode: 0o700 });
  const hook = buildHook([process.execPath, GATE]);
  if (!gateWorks || hook.script !== null) proveGate(hook, dir);
  gateWorks = true;
  const { command } = hook;
  const hooks = { "pantry-gate": { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command, timeout: 15 }] }] } };
  writeFileSync(path.join(dir, "hooks.json"), JSON.stringify(hooks), { mode: 0o600 });
}

/** The smallest share left in any window of the subscription. Anything unreadable counts as unknown, never as enough. */
async function agyQuotaLeft(run: Run): Promise<number> {
  const said = await report(run, ["usage", "--json"]).catch((err) => {
    throw err instanceof CliError && err.code === "not_found" ? err : new CliError("quota_unknown", err instanceof CliError ? `${err.code} ${err.detail}` : reasonOf(err));
  });
  if (said.code !== 0) {
    const err = ended(said, said.out);
    throw err.code === "auth" ? err : new CliError("quota_unknown", err.detail);
  }
  let left: unknown[] = [];
  try {
    const groups: any[] = JSON.parse(said.out).command.data.groups;
    left = groups.find((g) => g.name === "Gemini Models").buckets.map((b: any) => b.remaining_fraction);
  } catch {
    // Refused just below.
  }
  const readable = left.length > 0 && left.every((n) => typeof n === "number" && n >= 0 && n <= 1);
  if (!readable) throw new CliError("quota_unknown", "no readable quota");
  return Math.min(...(left as number[]));
}

// On globalThis because Next can load this module more than once.
const g = globalThis as typeof globalThis & { __agyJobs?: { queue: Promise<unknown>; running: number } };
const agyJobs = (g.__agyJobs ??= { queue: Promise.resolve(), running: 0 });

/**
 * Lets one job in at a time, each on a fresh reading. A job still running may
 * not show in that reading yet, so it holds back a share. Without a reserve the
 * reading is still made: having such a quota is part of being a subscription.
 */
async function admitAgy(cli: CliSettings, run: Run): Promise<() => void> {
  const turn = agyJobs.queue.then(async () => {
    const left = await agyQuotaLeft(run);
    if (cli.quotaReserve > 0 && left - agyJobs.running * HELD_PER_JOB <= cli.quotaReserve) {
      throw new CliError("quota", `${left} left with ${agyJobs.running} running`);
    }
    agyJobs.running++;
  });
  agyJobs.queue = turn.catch(() => {});
  await turn;
  return () => void agyJobs.running--;
}

/** agy has a mode that bills an API key. It is chosen in its settings file, which is only absent, or readable and without that choice. */
function checkAgySettings() {
  let settings: any;
  try {
    settings = JSON.parse(readSignInFile(homeOf(), ".gemini", "antigravity-cli", "settings.json").bytes.toString("utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    // Not the message of a parse error: it quotes the file.
    throw new CliError("auth", `settings.json of agy cannot be used: ${reasonOf(err)}`);
  }
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) throw new CliError("auth", "settings.json of agy is not an object");
  if (settings.modelProvider ?? "") throw new CliError("auth", "modelProvider is set in settings.json of agy, which means API billing");
}

/** The plans that are subscriptions. Anything else, a new name included, is refused until it is added here. */
const AGY_PLANS =
  /^(?:(?:ws-)?gemini-teams?-(?:standard|premium)-tier|(?:google-ai-|g1-)?(?:free|pro|ultra|individual|enterprise)(?:-tier)?|teams?-(?:standard|premium))$/i;

/** A model the program itself says it offers. */
export type LiveModel = { id: string; label: string };

/**
 * The models Pantry may use, out of agy's own list. It also lists other makers'
 * models: those are billed by use, outside the subscription and outside the
 * quota. Orchestrator models start agents of their own. Either name can give
 * one away.
 */
function usableModels(available: unknown): LiveModel[] {
  const fits = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= 120 && !/\p{Cc}/u.test(s) && !ORCHESTRATOR.test(s);
  return (Array.isArray(available) ? available : []).flatMap((m: any) =>
    fits(m?.modelId) && /^gemini-/i.test(m.modelId) && fits(m.name ?? m.modelId) ? [{ id: m.modelId, label: m.name ?? m.modelId }] : [],
  );
}

/** Opens a session on the subscription. No question is asked yet: this alone uses nothing of the plan. */
async function openAgy(io: CliIo, jobDir: string, cli: CliSettings) {
  const waiting = new Map<unknown, { resolve: (result: any) => void; reject: (err: Error) => void }>();
  const messages: { id: unknown; text: string }[] = [];
  let nextId = 0;
  const send = (m: object) => io.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  const call = (method: string, params: object) =>
    new Promise<any>((resolve, reject) => {
      const id = ++nextId;
      waiting.set(id, { resolve, reject });
      send({ id, method, params });
    });

  io.onLine((line) => {
    const m = event(line);
    if (m.method === "session/request_permission") {
      // Only an answer that was offered counts, so "no" is looked up. Without
      // one on offer the question is called off, which is a no too.
      const offered: any[] = Array.isArray(m.params?.options) ? m.params.options : [];
      const no = offered.find((o) => o?.kind === "reject_once") ?? offered.find((o) => o?.kind === "reject_always");
      send({ id: m.id, result: { outcome: no ? { outcome: "selected", optionId: no.optionId } : { outcome: "cancelled" } } });
    } else if (m.method === "session/update") {
      const u = m.params?.update;
      if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
        const last = messages.at(-1);
        if (last && last.id === u.messageId) last.text += u.content.text;
        else messages.push({ id: u.messageId, text: String(u.content.text) });
      } else if (["tool_call", "tool_call_update"].includes(u?.sessionUpdate) && ["in_progress", "completed"].includes(u.status)) {
        throw new CliError("policy", `${u.status}: ${nameOf(u.name)}`);
      }
    } else if (m.method && m.id !== undefined) {
      send({ id: m.id, error: { code: -32601, message: "Not supported" } });
    } else if (waiting.has(m.id)) {
      const { resolve, reject } = waiting.get(m.id)!;
      waiting.delete(m.id);
      const said = m.error && `${m.error.message} ${JSON.stringify(m.error.data ?? "")}`;
      if (m.error) reject(new CliError(classify(said), `error ${Number(m.error.code)}`));
      else resolve(m.result);
    }
  });

  await call("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "pantry", title: "Pantry", version: "1.0.0" },
  });
  const session = await call("session/new", { cwd: jobDir, mcpServers: [] });
  const sessionId = session?.sessionId;
  if (typeof sessionId !== "string" || !sessionId) throw new CliError("crashed", "no session id");

  const plan = session._meta?.antigravity?.tier?.id;
  const tier = typeof plan === "string" ? plan.trim() : "";
  if (!AGY_PLANS.test(tier) || !tier.toLowerCase().includes(cli.requireTier.toLowerCase())) {
    throw new CliError("tier", `signed in to "${nameOf(tier)}"`);
  }

  return { call, sessionId, messages, models: usableModels(session.models?.availableModels) };
}

async function talkToAgy(io: CliIo, jobDir: string, { cli, model: asked, system, user, schema }: Question): Promise<string> {
  const { call, sessionId, messages, models } = await openAgy(io, jobDir, cli);
  const model = models.find((m) => m.id === asked) ?? models.find((m) => m.label === asked);
  if (!model) throw new CliError("model", "not in the list");
  await call("session/set_model", { sessionId, modelId: model.id });

  const text =
    `${NO_TOOLS}\n\n${system}\n\n${user}\n\n` +
    `Answer with one JSON object and nothing else. It must match this JSON schema:\n${JSON.stringify(schema)}`;
  const done = await call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  const answer = messages.map((m) => m.text.trim()).filter(Boolean).at(-1) ?? "";
  if (done?.stopReason !== "end_turn") throw new CliError(classify(answer), `stopped: ${nameOf(done?.stopReason)}`);
  return answer;
}

/** Starts agy with the gate in place, for one conversation. */
function startAgy<T>({ run, jobDir }: Job, talk: (io: CliIo) => Promise<T>): Promise<T> {
  installGate(jobDir);
  return run({
    args: ["acp", "--include-default-customizations=false"],
    session: (io) => Promise.race([talk(io), io.closed.then((end) => { throw ended(end); })]),
  });
}

async function askAgy(q: Question, job: Job): Promise<string> {
  checkAgySettings();
  const release = await admitAgy(q.cli, job.run);
  try {
    return await startAgy(job, (io) => talkToAgy(io, job.jobDir, q));
  } finally {
    release(); // after run, and so after the last of its processes
  }
}

// ---------------------------------------------------------------------------
// claude: one message in, a stream of events out

async function checkClaudeSignIn({ run }: Job) {
  const { out, ...end } = await report(run, ["auth", "status"]);
  let auth: any = {};
  try {
    auth = JSON.parse(out) ?? {};
  } catch {
    // Refused just below.
  }
  const subscribed =
    end.code === 0 && auth.loggedIn === true && auth.authMethod === "claude.ai" &&
    typeof auth.subscriptionType === "string" && auth.subscriptionType.length > 0;
  // Not the whole reply: it names the account.
  if (!subscribed) throw new CliError("auth", `exit ${end.code}, authMethod ${nameOf(auth.authMethod)}, subscriptionType ${nameOf(auth.subscriptionType)}`);
}

async function askClaude({ model, effort, system, user, schema }: Question, job: Job): Promise<string> {
  await checkClaudeSignIn(job);
  return job.run({
    args: [
      "-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json",
      "--json-schema", JSON.stringify(schema),
      // It hands in its answer through a tool of its own.
      "--system-prompt", `${system}\n\n${NO_TOOLS} The one exception: hand in the JSON object with StructuredOutput.`,
      // The last two keep the user's own hooks, settings and CLAUDE.md files out.
      "--tools", "", "--setting-sources", "", "--safe-mode",
      "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
      "--no-session-persistence", "--disable-slash-commands", "--permission-mode", "dontAsk", "--permission-prompts", "none",
      ...(effort ? ["--effort", effort] : []),
      "--model", model,
    ],
    async session(io) {
      let result: any, structured: any;
      io.onLine((line) => {
        const e = event(line);
        const content: any[] = e.type === "assistant" && Array.isArray(e.message?.content) ? e.message.content : [];
        for (const block of content) {
          if (!/tool_use$/.test(block?.type)) continue;
          if (block.name !== "StructuredOutput") throw new CliError("policy", `${nameOf(block.type)}: ${nameOf(block.name)}`);
          structured = block.input;
        }
        if (e.type === "result") result = e;
      });
      io.end(`${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: user }] } })}\n`);
      const closed = await io.closed;
      if (closed.code !== 0 || !result || result.is_error) throw ended(closed, `${result?.subtype ?? "no result"} ${result?.result ?? ""}`);
      const answer = result.structured_output ?? structured;
      return answer ? JSON.stringify(answer) : String(result.result ?? "");
    },
  });
}

// ---------------------------------------------------------------------------
// codex: the question on stdin, a stream of events out

// The sandbox alone still lets it run commands.
const CODEX_TOOLS_OFF = ["shell_tool", "unified_exec", "apps", "browser_use", "computer_use", "image_generation", "multi_agent"].flatMap(
  (feature) => ["--disable", feature],
);

/** codex renews a sign-in in its last five minutes. The rest is for clocks that disagree. It comes on top of the time the run may take. */
const RENEWAL_MARGIN_MS = 10 * 60_000;

/**
 * When the token stops working, or null when that cannot be read. Strict: three
 * parts, each exactly as base64url writes it, and an object in the first two.
 */
export function expiresAt(token: unknown): number | null {
  const parts = typeof token === "string" ? token.split(".") : [];
  const bytes = parts.map((part) => Buffer.from(part, "base64url"));
  if (parts.length !== 3 || parts.some((part, i) => !part || bytes[i].toString("base64url") !== part)) return null;
  try {
    const [header, claims] = bytes.slice(0, 2).map((b) => JSON.parse(b.toString("utf8")));
    const isObject = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
    if (!isObject(header) || !isObject(claims) || typeof claims.exp !== "number") return null;
    const end = claims.exp * 1_000;
    return Number.isFinite(end) ? end : null;
  } catch {
    return null;
  }
}

/**
 * A home for one run with nothing in it but a checked copy of the sign-in. The
 * user's AGENTS.md and skills are not there to be found, and nothing that
 * happens to the original can change who is billed.
 */
function codexHome(jobDir: string, timeoutMs: number): string {
  const refuse = (why: string): never => {
    throw new CliError("auth", `auth.json of codex: ${why}`);
  };
  let bytes: Buffer, auth: any;
  try {
    const file = process.env.CODEX_HOME ? readSignInFile(process.env.CODEX_HOME, "auth.json") : readSignInFile(homeOf(), ".codex", "auth.json");
    // Windows has neither: there the folder of the user is closed to other users.
    if (process.getuid && file.stat.uid !== BigInt(process.getuid())) refuse("belongs to another user");
    if (process.getuid && (file.stat.mode & 0o077n) !== 0n) refuse("other users have access to it (it should be mode 600)");
    bytes = file.bytes;
    auth = JSON.parse(bytes.toString("utf8"));
  } catch (err) {
    // Not the message of a parse error: it quotes the file.
    throw err instanceof CliError ? err : new CliError("auth", `auth.json of codex cannot be used: ${reasonOf(err)}`);
  }
  if (auth?.auth_mode !== "chatgpt") refuse("not a ChatGPT sign-in");
  if (typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY) refuse("it holds an API key");
  // A renewal uses up the old token for good. Made here it would be thrown away
  // with the copy, and the user would be signed out, so it is left to them.
  const end = expiresAt(auth.tokens?.access_token);
  if (end === null) return refuse("it does not say when its token ends");
  const left = end - Date.now();
  if (!(left > timeoutMs + RENEWAL_MARGIN_MS)) throw new CliError("renew", `the token ends in ${Math.round(left / 60_000)} minutes`);

  const own = path.join(jobDir, "codex-home");
  mkdirSync(own, { mode: 0o700 });
  writeFileSync(path.join(own, "auth.json"), bytes, { mode: 0o600, flag: "wx" });
  return own;
}

/** Resolves to the variables that make codex use the sign-in that was checked. */
async function checkCodexSignIn({ run, jobDir }: Job, timeoutMs: number) {
  const extraEnv = { CODEX_HOME: codexHome(jobDir, timeoutMs) };
  const auth = await report(run, ["login", "status"], extraEnv);
  // At the start of a line, so that "Not logged in using ChatGPT" is a no.
  if (auth.code !== 0 || !/^\s*Logged in using ChatGPT/im.test(`${auth.out}\n${auth.stderr}`)) {
    throw new CliError("auth", `login status: exit ${auth.code}`);
  }
  return extraEnv;
}

async function askCodex({ model, effort, system, user, schema, timeoutMs }: Question, job: Job): Promise<string> {
  const { run, jobDir } = job;
  const extraEnv = await checkCodexSignIn(job, timeoutMs);
  const schemaFile = path.join(jobDir, "schema.json");
  writeFileSync(schemaFile, JSON.stringify(schema), { mode: 0o600 });
  return run({
    extraEnv,
    args: [
      "exec", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", ...CODEX_TOOLS_OFF,
      "--sandbox", "read-only", "-c", 'web_search="disabled"', "-c", "mcp_servers={}",
      // An empty home keeps the user's own AGENTS.md out. This does the same for one in a folder above the job's.
      "-c", "project_doc_max_bytes=0",
      ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []),
      "-C", jobDir, "-m", model, "--json", "--output-schema", schemaFile, "-",
    ],
    async session(io) {
      let answer = "", said = "", completed = false, failed = false;
      io.onLine((line) => {
        const { type, item, error, message } = event(line);
        if (type === "turn.completed") completed = true;
        if (type === "turn.failed") failed = true;
        // An "error" event alone can be a retry that works out. Whether the turn
        // did is up to the two above.
        if (type === "error" || type === "turn.failed") said = String(error?.message ?? message ?? said);
        // An "error" item is only a notice, such as a slower connection being used.
        else if (item?.type === "error") said = String(item.message ?? said);
        // Everything else that is not text is a tool.
        else if (item && !["agent_message", "reasoning"].includes(item.type)) throw new CliError("policy", `${nameOf(type)}: ${nameOf(item.type)}`);
        else if (type === "item.completed" && item?.type === "agent_message") answer = String(item.text ?? "");
      });
      io.end(`${system}\n\n${NO_TOOLS}\n\n${user}`);
      const closed = await io.closed;
      // A message from a turn that did not finish is not the answer.
      if (closed.code !== 0 || failed || !completed) throw ended(closed, said);
      return answer;
    },
  });
}

// ---------------------------------------------------------------------------

/** Runs `fn` in a job folder of its own, once the program has shown that it can run without tools. */
async function withProgram<T>(cli: CliSettings, timeoutMs: number, fn: (job: Job) => Promise<T>): Promise<T> {
  const deadline = performance.now() + timeoutMs; // for the checks and the answer together
  try {
    return await withJobDir(resolveDataDir(), async (jobDir) => {
      const run = runner(cli, jobDir, deadline);
      await checkIsolation(cli, run);
      return fn({ run, jobDir });
    });
  } catch (err) {
    throw err instanceof CliError ? err : new CliError("crashed", reasonOf(err));
  }
}

const ASK: Record<CliProvider, (q: Question, job: Job) => Promise<string>> = { agy: askAgy, claude: askClaude, codex: askCodex };

/** One question to the program in `cli`. Resolves to the text of its answer, and fails with a CliError. */
export const askCli = (question: Question): Promise<string> =>
  withProgram(question.cli, question.timeoutMs, (job) => ASK[question.cli.provider](question, job));

// ---------------------------------------------------------------------------
// Is it connected? The same checks as before a question, without the question.

/** `models`: only from a program that lists its own. `detail` is for the server log. */
export type CliProbe = { connected: true; models?: LiveModel[] } | { connected: false; code: CliErrorCode; detail: string };

const PROBE_TIMEOUT_MS = 25_000;
const PROBE_FRESH_MS = 15_000;

const PROBE: Record<CliProvider, (cli: CliSettings, job: Job) => Promise<LiveModel[] | void>> = {
  async agy(cli, job) {
    checkAgySettings();
    await agyQuotaLeft(job.run); // only that it can be read: an empty plan is still connected
    const { models } = await startAgy(job, (io) => openAgy(io, job.jobDir, cli));
    if (!models.length) throw new CliError("model", "it lists no model Pantry may use");
    return models;
  },
  claude: (_cli, job) => checkClaudeSignIn(job),
  // As before the longest run, so that what is shown as connected can also be used.
  codex: async (_cli, job) => void (await checkCodexSignIn(job, MAX_RUN_MS)),
};

const known = globalThis as typeof globalThis & { __cliProbes?: Map<string, { doneAt: number; result: Promise<CliProbe> }> };
const probes = (known.__cliProbes ??= new Map());

/**
 * Whether a program is installed, can run without tools and is signed in to a
 * subscription. It is never asked a question. An answer is kept for a few
 * seconds, and `refresh` does not settle for that one.
 */
export function probeCli(cli: CliSettings, refresh = false): Promise<CliProbe> {
  const key = `${programOf(cli)} ${cli.requireTier}`;
  const last = probes.get(key);
  // One that is still running is new enough for anybody, and one at a time is enough.
  if (last && Date.now() - last.doneAt < (refresh ? 0 : PROBE_FRESH_MS)) return last.result;
  if (refresh) isolated.delete(programOf(cli));

  const probe = { doneAt: Infinity, result: undefined as unknown as Promise<CliProbe> };
  probe.result = withProgram(cli, PROBE_TIMEOUT_MS, (job) => PROBE[cli.provider](cli, job)).then(
    (models): CliProbe => ({ connected: true, ...(models && { models }) }),
    (err: CliError): CliProbe => ({ connected: false, code: err.code, detail: err.detail }),
  ).finally(() => void (probe.doneAt = Date.now()));
  probes.set(key, probe);
  return probe.result;
}
