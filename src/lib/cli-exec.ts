// Runs command-line programs for one job: a folder of its own, a process group
// for each program, a short list of environment variables, and limits on time
// and output. Nothing is left behind when withJobDir returns. Node built-ins only:
// scripts/start.mjs loads this file too, without a build.
import type { ChildProcessWithoutNullStreams } from "node:child_process";

// Loaded this way so that Next's build does not follow these runtime paths: it
// would take them for assets and trace the whole project into every page.
const { spawn } = process.getBuiltinModule("node:child_process");
const { randomUUID } = process.getBuiltinModule("node:crypto");
const { mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } =
  process.getBuiltinModule("node:fs");
const path = process.getBuiltinModule("node:path");
const { StringDecoder } = process.getBuiltinModule("node:string_decoder");

const MAX_OUTPUT = 2 * 1024 * 1024;
const STDERR_TAIL = 8 * 1024;
const GRACE_MS = 3_000;
const DEAD_WAIT_MS = 5_000;

export type CliErrorCode =
  | "auth" | "renew" | "tier" | "quota" | "quota_unknown" | "model" | "gate" | "policy" | "not_found" | "timeout" | "too_large" | "crashed";

/**
 * `code` says what went wrong. `detail` is for the server log: only Pantry's own
 * words, codes and names, never what a program wrote, which can hold paths, addresses and tokens.
 */
export class CliError extends Error {
  code: CliErrorCode;
  detail: string;
  constructor(code: CliErrorCode, detail = "") {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

/** What kind of error it was. Not its message: that quotes paths, or the file that was read. */
export const reasonOf = (err: unknown) => {
  const { code, name } = (err ?? {}) as { code?: unknown; name?: unknown };
  return nameOf(code) || nameOf(name) || "unknown";
};
/** A plain name out of what a program wrote, or blank when it is anything more than that. */
export const nameOf = (v: unknown) => (typeof v === "string" && /^[\w-]{1,40}$/.test(v) ? v : "");

const ALLOWED = [
  "HOME", "PATH", "USER", "LOGNAME", "LANG", "TERM", "TMPDIR",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
];

/** What a program needs to run as the signed-in user. A list of what stays, so that no key or password can slip through. */
export function childEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(ALLOWED.filter((k) => base[k] !== undefined).map((k) => [k, base[k]])) as NodeJS.ProcessEnv;
}

// ---------------------------------------------------------------------------
// Processes

/** Leaders of process groups that may still have members, and the job folder of each. */
const live = new Map<number, string>();

function signalGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

process.on("exit", () => {
  for (const pid of live.keys()) signalGroup(pid, "SIGKILL");
});

async function groupEnds(pid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (groupAlive(pid)) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
  return true;
}

/** Ends a whole process group: asked first, forced after the grace period. True once nothing of it is left. */
export async function killGroup(pid: number): Promise<boolean> {
  if (!live.has(pid)) return true; // the number may belong to somebody else by now
  signalGroup(pid, "SIGTERM");
  if (!(await groupEnds(pid, GRACE_MS))) {
    signalGroup(pid, "SIGKILL");
    if (!(await groupEnds(pid, DEAD_WAIT_MS))) return false;
  }
  live.delete(pid);
  return true;
}

// ---------------------------------------------------------------------------
// Job folders

const OWNER = ".owner.json";

const attempt = (read: () => string) => {
  try {
    return read();
  } catch {
    return "";
  }
};

/**
 * What Linux says about a process, or null: elsewhere, or when it is gone.
 * `start` is counted from boot, so a number that is used again has another one.
 */
function inspect(pid: number) {
  const at = `/proc/${pid}`;
  const stat = attempt(() => readFileSync(`${at}/stat`, "utf8"));
  if (!stat) return null;
  const nameEnd = stat.lastIndexOf(")"); // the name may hold spaces
  const fields = stat.slice(nameEnd + 2).split(" ");
  const args = attempt(() => readFileSync(`${at}/cmdline`, "utf8")).split("\0");
  return {
    start: fields[19],
    group: Number(fields[2]),
    session: Number(fields[3]),
    name: stat.slice(stat.indexOf("(") + 1, nameEnd),
    args,
    cmd: args.join(" ").trim(),
    cwd: attempt(() => readlinkSync(`${at}/cwd`)),
  };
}
type ProcessInfo = NonNullable<ReturnType<typeof inspect>>;

/** Written down next to the job, for the next server in case this one is killed. */
function noteOwner(jobDir: string, childPid: number, bin: string) {
  const childStart = inspect(childPid)?.start ?? null;
  writeFileSync(path.join(jobDir, OWNER), JSON.stringify({ serverPid: process.pid, childPid, childStart, bin }), { mode: 0o600 });
}

/**
 * The process group a dead server left running for this folder, or null. The
 * program has to match in start time and looks: the number alone may be
 * somebody else's by now. When the program itself has ended, one member of its
 * group that is shown to be ours is enough.
 */
function orphanOf(jobDir: string): number | null {
  let note: { childPid?: unknown; childStart?: unknown; bin?: unknown } | null, real: string;
  try {
    note = JSON.parse(readFileSync(path.join(jobDir, OWNER), "utf8"));
    real = realpathSync(jobDir);
  } catch {
    return null;
  }
  const { childPid: pid, childStart: start, bin } = note ?? {};
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 2) return null;
  if (typeof bin !== "string" || !bin || typeof start !== "string" || !/^\d+$/.test(start)) return null;

  const name = path.basename(bin);
  const leader = inspect(pid);
  // A number is not given out again while a group still goes by it: if somebody
  // else has it now, nothing of ours is left.
  if (leader && leader.start !== start) return null;
  const inFolder = (p: ProcessInfo) =>
    p.cwd === real || p.cwd.startsWith(real + path.sep) || p.cmd.includes(jobDir) || p.cmd.includes(real);
  if (leader && (inFolder(leader) || leader.name === name || leader.cmd.includes(name))) return pid;
  if (!groupAlive(pid)) return null;

  // runCli starts every program in a session of its own, so its group and its
  // session have the same number. A job started from a shell does not.
  const isOurs = (p: ProcessInfo | null) =>
    p !== null && p.group === pid && p.session === pid && Number(p.start) >= Number(start) &&
    (inFolder(p) || p.args.some((a) => a === bin || path.basename(a) === bin));
  try {
    return readdirSync("/proc").some((n) => /^\d+$/.test(n) && isOurs(inspect(Number(n)))) ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Clears up after servers that are no longer running: first what they left
 * running, then its folder. A folder that belongs to a living server is never
 * touched, and neither is a process that cannot be shown to be ours.
 */
export async function cleanDeadJobDirs(dataDir: string): Promise<void> {
  const root = path.join(dataDir, "tmp");
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return; // nothing was ever run
  }
  await Promise.all(
    names.map(async (name) => {
      const server = Number(/^run-([1-9]\d*)-/.exec(name)?.[1]);
      if (!server) return;
      try {
        process.kill(server, 0);
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") return;
      }
      const jobDir = path.join(root, name);
      const orphan = orphanOf(jobDir);
      if (orphan) {
        live.set(orphan, jobDir);
        if (!(await killGroup(orphan))) return; // it can still write there
      }
      rmSync(jobDir, { recursive: true, force: true });
    }),
  );
}

// ---------------------------------------------------------------------------
// One run

export type CliEnd = { code: number | null; stderr: string };
export type CliIo = {
  write: (text: string) => void;
  end: (text?: string) => void;
  /** Gets every line of the program's output. An error thrown there ends the run at once. */
  onLine: (fn: (line: string) => void) => void;
  /** Resolves when the program has ended. */
  closed: Promise<CliEnd>;
};

export type CliRun<T> = {
  jobDir: string;
  bin: string;
  args: string[];
  timeoutMs: number;
  /** Variables on top of childEnv. */
  extraEnv?: Record<string, string>;
  /** Holds the conversation and returns the result. */
  session: (io: CliIo) => Promise<T>;
};

/** Gives `fn` a private folder, and removes it when everything that ran there has ended. */
export async function withJobDir<T>(dataDir: string, fn: (jobDir: string) => Promise<T>): Promise<T> {
  const jobDir = path.join(dataDir, "tmp", `run-${process.pid}-${randomUUID()}`);
  mkdirSync(jobDir, { recursive: true, mode: 0o700 });
  try {
    return await fn(jobDir);
  } finally {
    // A process that would not die can still write there.
    if (![...live.values()].includes(jobDir)) rmSync(jobDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** One program in a folder from withJobDir. Its whole process group has ended when this returns. */
export async function runCli<T>({ jobDir, bin, args, timeoutMs, extraEnv, session }: CliRun<T>): Promise<T> {
  let child: ChildProcessWithoutNullStreams | undefined;
  let timer: NodeJS.Timeout | undefined;
  const { promise: failed, reject: fail } = Promise.withResolvers<never>();
  failed.catch(() => {});
  try {
    const program = spawn(bin, args, {
      cwd: jobDir, env: { ...childEnv(process.env), ...extraEnv }, shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"],
    });
    child = program;
    const { pid } = program;
    program.on("error", (err: NodeJS.ErrnoException) =>
      fail(new CliError(["ENOENT", "EACCES"].includes(err.code ?? "") ? "not_found" : "crashed", reasonOf(err))),
    );
    if (pid) {
      live.set(pid, jobDir);
      noteOwner(jobDir, pid, bin);
      // The program itself is done: whatever it started and left behind ends
      // too, and with it the last hold on the pipes.
      program.on("exit", () => void killGroup(pid));
    }
    timer = setTimeout(() => fail(new CliError("timeout")), timeoutMs);

    let onLine: (line: string) => void = () => {};
    let size = 0;
    let rest = "";
    let over = false;
    let stderr = "";
    const decoder = new StringDecoder("utf8");
    /** No grace period: the program is doing something it must not, or flooding us. */
    const stopNow = (err: unknown) => {
      over = true;
      rest = "";
      if (pid) signalGroup(pid, "SIGKILL");
      fail(err);
    };
    const take = (line: string) => {
      if (over || !line.trim()) return;
      try {
        onLine(line);
      } catch (err) {
        stopNow(err);
      }
    };
    program.stdout.on("data", (chunk: Buffer) => {
      if (over) return;
      size += chunk.length;
      if (size > MAX_OUTPUT) return stopNow(new CliError("too_large"));
      const lines = (rest + decoder.write(chunk)).split("\n");
      rest = lines.pop() ?? "";
      lines.forEach(take);
    });
    program.stderr.setEncoding("utf8");
    program.stderr.on("data", (text: string) => {
      stderr = (stderr + text).slice(-STDERR_TAIL);
    });
    program.stdin.on("error", () => {}); // it ended without reading everything, which its exit code will say
    const closed = new Promise<CliEnd>((resolve) => {
      program.on("close", (code) => {
        take(rest);
        resolve({ code, stderr });
      });
    });

    const io: CliIo = {
      write: (text) => void program.stdin.write(text),
      end: (text = "") => void program.stdin.end(text),
      onLine: (fn) => void (onLine = fn),
      closed,
    };
    return await Promise.race([failed, session(io)]);
  } finally {
    clearTimeout(timer);
    if (child?.pid) await killGroup(child.pid);
  }
}
