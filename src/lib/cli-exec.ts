// Runs command-line programs for one job: a folder of its own, a process group
// for each program (on Windows a job object, see windows-jobs.ts), a short list of environment
// variables, and limits on time and output. Nothing is left behind when withJobDir
// returns, unless a program would not end: then its folder stays for the next
// start to clear. There is never a shell in between. Node built-ins only:
// scripts/start.mjs loads this file too, without a build.
import type { Readable, Writable } from "node:stream";
import { endIdleHelper, JobError, recoverJobs, startJob, type Box, type LeftBox } from "./windows-jobs.ts";

// Loaded this way so that Next's build does not follow these runtime paths: it
// would take them for assets and trace the whole project into every page.
const { execFileSync, spawn } = process.getBuiltinModule("node:child_process");
const { randomUUID } = process.getBuiltinModule("node:crypto");
const { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } =
  process.getBuiltinModule("node:fs");
const path = process.getBuiltinModule("node:path");
const { StringDecoder } = process.getBuiltinModule("node:string_decoder");

const WINDOWS = process.platform === "win32";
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
/** Without these, programs on Windows do not start, or do not find the user's files. */
const ALLOWED_ON_WINDOWS = [
  "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "SystemRoot", "SystemDrive", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP",
  "ProgramFiles", "ProgramFiles(x86)", "ProgramData",
];

/** One variable as Windows reads it: "Path" and "PATH" are the same one there. */
const windowsVar = (env: NodeJS.ProcessEnv, name: string) =>
  env[name] ?? Object.entries(env).find(([k, v]) => v !== undefined && k.toUpperCase() === name.toUpperCase())?.[1];

/** What a program needs to run as the signed-in user. A list of what stays, so that no key or password can slip through. */
export function childEnv(base: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const windows = platform === "win32";
  const names = windows ? [...ALLOWED, ...ALLOWED_ON_WINDOWS] : ALLOWED;
  return Object.fromEntries(names.map((k) => [k, windows ? windowsVar(base, k) : base[k]]).filter(([, v]) => v !== undefined)) as NodeJS.ProcessEnv;
}

/** A program that comes with Windows, by its full path: a name alone could find somebody else's. */
export function system32(env: NodeJS.ProcessEnv, ...parts: string[]): string {
  const root = windowsVar(env, "SystemRoot") ?? "";
  return path.win32.join(/^[A-Za-z]:[\\/][^"%*?<>|]*$/.test(root) ? root : "C:\\Windows", "System32", ...parts);
}

// ---------------------------------------------------------------------------
// Paths

/**
 * The steps of a full path. Only the letter of a drive is the same large and small:
 * a folder on Windows can tell "Tools" from "tools", so path.relative, which does
 * not, could take a neighbour for the folder itself.
 */
function stepsOf(full: string): string[] {
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(full);
  const [root, ...steps] = windows ? full.replace(/^[a-z]/, (c) => c.toUpperCase()).split(/[\\/]/) : full.split("/");
  return [root, ...steps.filter(Boolean)];
}

/** Both are real paths, as realpathSync.native gives them. */
export const sameCanonicalPath = (a: string, b: string) => {
  const [x, y] = [stepsOf(a), stepsOf(b)];
  return x.length === y.length && x.every((step, i) => step === y[i]);
};
/** The same. A folder is not inside itself. */
export function isInsideCanonical(root: string, target: string): boolean {
  const [x, y] = [stepsOf(root), stepsOf(target)];
  return x.length < y.length && x.every((step, i) => step === y[i]) && !y.some((step) => step === "." || step === "..");
}

/** Throws when the file or any folder above it is a link; on Windows a junction is one too. From the top, so that a link to nowhere is found as well. */
export function assertNoAncestorLinks(file: string) {
  const all = [path.resolve(file)];
  while (path.dirname(all[0]) !== all[0]) all.unshift(path.dirname(all[0]));
  for (const at of all) if (lstatSync(at).isSymbolicLink()) throw new Error("behind a link");
}

// ---------------------------------------------------------------------------
// Which file to start

const notFound = (detail: string) => new CliError("not_found", detail);
const NODE_SCRIPT = /\.[cm]?js$/i;
/** On Windows, in the order they are looked for. A real program beats a script of the same name next to it. */
const RUNNABLE = [".exe", ".com", ".cmd", ".bat"];
const MAX_SHIM = 16 * 1024;

/** The real path of a file that is itself neither a link nor anything but a file. */
function plainFile(file: string, otherwise: string): string {
  try {
    if (lstatSync(file).isFile()) return realpathSync.native(file);
  } catch {
    // Refused just below.
  }
  throw notFound(otherwise);
}

/** Folder by folder, as PATH lists them. Only full paths count: "." would be whatever folder a job runs in. */
function findOnWindows(bin: string, env: NodeJS.ProcessEnv): string {
  const full = /^[A-Za-z]:[\\/]/.test(bin) || path.isAbsolute(bin);
  if (/^[\\/]{2}/.test(bin) || (!full && /[\\/:]/.test(bin))) throw notFound("not a name or a full path");
  const dirs = full ? [""] : (windowsVar(env, "PATH") ?? "").split(";").map((d) => d.trim().replace(/^"(.*)"$/, "$1")).filter((d) => path.isAbsolute(d));
  const endings = NODE_SCRIPT.test(bin) || RUNNABLE.includes(path.extname(bin).toLowerCase()) ? [""] : RUNNABLE;
  for (const dir of dirs) {
    for (const ending of endings) {
      const file = path.join(dir, bin + ending);
      try {
        if (statSync(file).isFile()) return file;
      } catch {
        // Not there, or a folder that is closed to us.
      }
    }
  }
  throw notFound("not in PATH");
}

/** The .cmd files that npm, pnpm and yarn write for a Node program. `script` is its path from the folder of the file. */
function knownShims(script: string): string[] {
  const long = (at: string) => `"${at}\\node.exe"`;
  const target = (at: string) => `"${at}\\${script}"`;
  const pick = (last: string[]) => [`IF EXIST ${long("%dp0%")} (`, 'SET "_prog=%dp0%\\node.exe"', ") ELSE (", 'SET "_prog=node"', ...last, ")"];
  const findSelf = [":find_dp0", "SET dp0=%~dp0", "EXIT /b"];
  const start = ["@ECHO off", "GOTO start", ...findSelf, ":start", "SETLOCAL", "CALL :find_dp0"];
  const noJs = "SET PATHEXT=%PATHEXT:;.JS;=;%";
  const leave = "endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% &";
  const old = (before: string[], inside: string[]) => [
    ...before, `@IF EXIST ${long("%~dp0")} (`, `${long("%~dp0")} ${target("%~dp0")} %*`, ") ELSE (", ...inside, `@${noJs}`, `node ${target("%~dp0")} %*`, ")",
  ];
  return [
    // npm today, and the two before it
    [...start, ...pick([]), `${leave} set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%" ${target("%dp0%")} %*`],
    [...start, ...pick([noJs]), `${leave} "%_prog%" ${target("%dp0%")} %*`],
    ["@ECHO off", "SETLOCAL", "CALL :find_dp0", ...pick([noJs]), `"%_prog%" ${target("%dp0%")} %*`, "ENDLOCAL", "EXIT /b %errorlevel%", ...findSelf],
    // the first npm ones and yarn, then pnpm
    old([], ["@SETLOCAL"]),
    old(["@SETLOCAL"], []),
  ].map((lines) => lines.join("\n"));
}

/**
 * The Node program behind a .cmd or .bat file, so that it can be started without
 * cmd.exe. Only a file that is, but for spaces and empty lines, exactly what a
 * package manager writes: one more command, variable or argument in it and it is refused.
 */
function scriptOfShim(file: string): string {
  const refuse = () => notFound(UNSUPPORTED_SHIM);
  const real = plainFile(file, UNSUPPORTED_SHIM);
  if (lstatSync(real).size > MAX_SHIM) throw refuse();
  const text = readFileSync(real, "utf8");
  const script = /"%(?:~dp0|dp0%)\\([^"%\r\n]+\.[cm]?js)" +%\*/i.exec(text)?.[1];
  if (!script) throw refuse();
  const plain = (s: string) => s.split(/\r?\n/).map((l) => l.trim().replace(/ +/g, " ")).filter(Boolean).join("\n");
  if (!knownShims(script).some((known) => plain(known) === plain(text))) throw refuse();

  // Only a program that was installed under the folder of the file.
  const dir = realpathSync.native(path.dirname(file));
  const target = plainFile(path.resolve(dir, ...script.split("\\")), UNSUPPORTED_SHIM);
  if (!isInsideCanonical(dir, target)) throw refuse();
  return target;
}
export const UNSUPPORTED_SHIM = "unsupported_windows_shim";

/**
 * What to start for a program name or full path, and the arguments that go in
 * front. A Node script runs in the Node that runs Pantry. On Windows the search
 * is done here, since what npm installs there needs a shell to start.
 */
export function resolveCommand(bin: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): { command: string; argsPrefix: string[] } {
  if (platform !== "win32") {
    if (!path.isAbsolute(bin) || !NODE_SCRIPT.test(bin)) return { command: bin, argsPrefix: [] };
    plainFile(bin, "not a regular file");
    return { command: process.execPath, argsPrefix: [bin] };
  }
  const file = findOnWindows(bin, env);
  if (/\.(?:exe|com)$/i.test(file)) return { command: file, argsPrefix: [] };
  return { command: process.execPath, argsPrefix: [NODE_SCRIPT.test(file) ? plainFile(file, "not a regular file") : scriptOfShim(file)] };
}

// ---------------------------------------------------------------------------
// Processes

/**
 * Programs whose group may still have members, by number. Only on Windows: `end`
 * ends the job object of one, and `ending` is the one attempt to do so.
 */
const live = new Map<number, { jobDir: string; end?: () => Promise<boolean>; ending?: Promise<boolean> }>();
/** Folders of programs that may be running without a number that is known. */
const kept = new Set<string>();
const inUse = (jobDir: string) => kept.has(jobDir) || [...live.values()].some((l) => l.jobDir === jobDir);

function signalGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}

/** Whether a process exists, or for a negative number a group. */
function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
const groupAlive = (pid: number) => exists(-pid);

// Windows does this itself, see windows-jobs.ts.
process.on("exit", () => {
  if (!WINDOWS) for (const pid of live.keys()) signalGroup(pid, "SIGKILL");
});

async function groupEnds(pid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (groupAlive(pid)) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
  return true;
}

/**
 * Ends a whole process group: asked first, forced after the grace period. Windows
 * has no polite request that a program without a window would get, so there it is
 * forced from the start. True once nothing of it is left.
 */
export async function killGroup(pid: number): Promise<boolean> {
  const leader = live.get(pid);
  if (!leader) return true; // the number may belong to somebody else by now
  if (leader.end) {
    return (leader.ending ??= leader.end().then((ended) => {
      if (ended) live.delete(pid);
      return ended;
    }));
  }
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
/** At the end of the name of a folder that is being removed. Windows only. */
const DONE = "-done";

function attempt(read: () => string | Buffer): string {
  try {
    return String(read());
  } catch {
    return "";
  }
}

/** False when somebody is still in it: then the folder stays, and the next start of the server tries again. */
async function removeJobDir(jobDir: string): Promise<boolean> {
  let at = jobDir;
  for (let tries = 1; ; tries++) {
    try {
      // Windows does not rename a folder in use. Asked first, so that no program
      // that is still there loses the files that keep its tools off.
      if (WINDOWS && at === jobDir) {
        renameSync(jobDir, `${jobDir}${DONE}`);
        at = `${jobDir}${DONE}`;
      }
      rmSync(at, { recursive: true, force: true, maxRetries: 3 });
      return true;
    } catch (err) {
      const { code = "" } = err as NodeJS.ErrnoException;
      if (code === "ENOENT") return true;
      if (!["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(code)) throw err;
      if (!WINDOWS || tries >= 10) return false;
      await new Promise((r) => setTimeout(r, 100)); // the system lets go a moment after a program has ended
    }
  }
}

/**
 * What Linux says about a process, or null when it is gone.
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

/** macOS keeps no folder of processes, so ps is asked. In UTC, so that a trip does not change when a program started. */
const ps = (...args: string[]) =>
  attempt(() => execFileSync("/bin/ps", ["-ww", ...args], {
    encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC" } as unknown as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "ignore"], timeout: 5_000, maxBuffer: 32 * 1024 * 1024,
  }));
const oneSpace = (s: string) => s.trim().replace(/\s+/g, " ");

/**
 * Written down next to the job, for the next server in case this one is killed.
 * `bin` is the file that runs, and `childStart` when it started, as exactly as the
 * system knows: two processes with one number never have the same.
 */
function noteOwner(jobDir: string, childPid: number, bin: string) {
  const childStart = (process.platform === "darwin" ? oneSpace(ps("-o", "lstart=", "-p", String(childPid))) : inspect(childPid)?.start) || null;
  writeFileSync(path.join(jobDir, OWNER), JSON.stringify({ serverPid: process.pid, childPid, childStart, bin }), { mode: 0o600 });
}

type OwnerNote = { childPid?: unknown; childStart?: unknown; bin?: unknown };
/** The number of a program that is still running and shown to be ours, null for none, or no way to tell. */
type Orphan = number | null | "unsure";

/** What a dead server left running for this folder. A number alone proves nothing: it may be somebody else's by now. */
function orphanOf(jobDir: string, platform: NodeJS.Platform): Orphan {
  let note: OwnerNote | null, real: string;
  try {
    note = JSON.parse(readFileSync(path.join(jobDir, OWNER), "utf8"));
    real = realpathSync.native(jobDir);
  } catch {
    return null;
  }
  const { childPid: pid, childStart: start, bin } = note ?? {};
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 2) return null;
  if (typeof bin !== "string" || !bin) return null;
  if (platform === "darwin") return orphanOnMac(pid, start, bin, [jobDir, real]);
  return typeof start === "string" && /^\d+$/.test(start) ? orphanOnLinux(pid, start, bin, jobDir, real) : null;
}

/** Told apart by when they started, their group and what they were started with. */
function orphanOnMac(pid: number, start: unknown, bin: string, dirs: string[]): Orphan {
  if (!groupAlive(pid)) return null;
  const table = ps("-ax", "-o", "pid=,pgid=,lstart=,command=").split("\n").flatMap((line) => {
    const [, id, group, started, cmd] = /^\s*(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(line) ?? [];
    return id ? [{ id: Number(id), group: Number(group), start: oneSpace(started), cmd }] : [];
  });
  if (!table.length || typeof start !== "string" || !start) return "unsure";
  const leader = table.find((p) => p.id === pid);
  if (leader && leader.start !== start) return null; // as on Linux
  const at = (s: string) => Date.parse(`${s} UTC`);
  const name = path.basename(bin);
  const isOurs = (p: (typeof table)[number]) =>
    p.group === pid && at(p.start) >= at(start) &&
    (dirs.some((d) => p.cmd.includes(d)) || (path.isAbsolute(bin) && p.cmd.includes(bin)) || p.cmd.split(" ").some((a) => path.basename(a) === name));
  return table.some(isOurs) ? pid : "unsure";
}

/**
 * The program has to match in start time and looks. When the program itself has
 * ended, one member of its group that is shown to be ours is enough.
 */
function orphanOnLinux(pid: number, start: string, bin: string, jobDir: string, real: string): number | null {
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

// Windows: every folder has a note from its first moment, and one that names the
// box before there is one. So the note always says what there can be to end, and a
// folder whose note does not is left alone.

const windowsHost = () => ({ powershell: system32(process.env, "WindowsPowerShell", "v1.0", "powershell.exe"), env: childEnv(process.env) });

/** Null: there is none yet. Never seen half written. */
function noteBox(jobDir: string, box: LeftBox | null) {
  const file = path.join(jobDir, OWNER);
  writeFileSync(`${file}.new`, JSON.stringify({ serverPid: process.pid, ...(box ?? { jobName: null }) }), { mode: 0o600 });
  renameSync(`${file}.new`, file);
}

const isPid = (v: unknown) => Number.isInteger(v) && (v as number) > 0 && (v as number) < 2 ** 31;
const isFileTime = (v: unknown) => typeof v === "string" && /^[1-9]\d{0,18}$/.test(v) && BigInt(v) < 2n ** 63n;

/** The box of a folder, null when nothing was ever started in there, or no way to tell. */
function boxOf(jobDir: string): LeftBox | null | "unsure" {
  try {
    if (jobDir.endsWith(DONE)) return null; // it was shown to be free, see removeJobDir
    const names = readdirSync(jobDir);
    if (names.every((n) => n === `${OWNER}.new`)) return null; // the server ended while it made the folder
    const box: { [K in keyof LeftBox]?: unknown } = JSON.parse(readFileSync(path.join(jobDir, OWNER), "utf8"));
    const { jobName, helperPid, helperStart, bin, childPid, childStart } = box;
    if (jobName === null && helperPid === undefined) return null;
    const named = typeof jobName === "string" && /^Local\\pantry-job-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(jobName);
    const child = (childPid === undefined && childStart === undefined) || (isPid(childPid) && isFileTime(childStart));
    return named && isPid(helperPid) && isFileTime(helperStart) && typeof bin === "string" && bin && child ? (box as LeftBox) : "unsure";
  } catch {
    return "unsure";
  }
}

/** The folders in which nothing runs any more, once whatever did has been ended. */
async function freeOnWindows(jobDirs: string[]): Promise<string[]> {
  const left = jobDirs.map((dir) => ({ dir, box: boxOf(dir) }));
  const free = left.filter(({ box }) => box === null).map(({ dir }) => dir);
  const boxed = left.filter((l): l is { dir: string; box: LeftBox } => l.box !== null && l.box !== "unsure");
  if (boxed.length) {
    const said = await recoverJobs(windowsHost(), boxed.map(({ box }) => box), DEAD_WAIT_MS).catch(() => []);
    endIdleHelper(); // the script that starts the server would keep it for nothing
    free.push(...boxed.filter((_, i) => said[i] === "ok").map(({ dir }) => dir));
  }
  return free;
}

/**
 * Clears up after servers that are no longer running: first what they left
 * running, then its folder. A folder that belongs to a living server is never
 * touched, and neither is a process that cannot be shown to be ours. When there is
 * no way to tell, the folder stays too.
 */
export async function cleanDeadJobDirs(dataDir: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const root = path.join(dataDir, "tmp");
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return; // nothing was ever run
  }
  const dead = names.filter((name) => {
    const server = Number(/^run-([1-9]\d*)-/.exec(name)?.[1]);
    return server && !exists(server);
  }).map((name) => path.join(root, name));
  if (platform === "win32") return void (await Promise.all((await freeOnWindows(dead)).map(removeJobDir)));
  await Promise.all(
    dead.map(async (jobDir) => {
      const orphan = orphanOf(jobDir, platform);
      if (orphan === "unsure") return;
      if (orphan) {
        live.set(orphan, { jobDir });
        if (!(await killGroup(orphan))) return; // it can still write there
      }
      await removeJobDir(jobDir);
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

/** Gives `fn` a private folder, and removes it once everything that ran there has ended. */
export async function withJobDir<T>(dataDir: string, fn: (jobDir: string) => Promise<T>): Promise<T> {
  const jobDir = path.join(dataDir, "tmp", `run-${process.pid}-${randomUUID()}`);
  mkdirSync(jobDir, { recursive: true, mode: 0o700 });
  try {
    if (WINDOWS) noteBox(jobDir, null);
    return await fn(jobDir);
  } finally {
    // A process that would not die can still write there.
    if (!inUse(jobDir)) await removeJobDir(jobDir);
  }
}

type Program = {
  pid?: number;
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  /** Resolves when it could not be started. */
  broken?: Promise<NodeJS.ErrnoException>;
  exited: Promise<unknown>;
  /** The same, and all output has been read. */
  closed: Promise<number | null>;
  /** Windows only. */
  end?: () => Promise<boolean>;
};
type StartOptions = { cwd: string; env: NodeJS.ProcessEnv };

/** As the leader of a new process group. */
function startGroup(command: string, args: string[], options: StartOptions): Program {
  const child = spawn(command, args, { ...options, shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  const { pid, stdin, stdout, stderr } = child;
  return {
    pid, stdin, stdout, stderr,
    broken: new Promise((resolve) => child.on("error", resolve)),
    exited: new Promise((resolve) => child.on("exit", resolve)),
    closed: new Promise((resolve) => child.on("close", resolve)),
  };
}

/** What a JobError about Windows itself is logged as. Never a reason to start the program without a job object. */
export const NO_JOB = "no Windows job object";

/** In a job object, which holds also what it starts. */
async function startBoxed(command: string, args: string[], { cwd, env }: StartOptions): Promise<Program> {
  // The note has room for one box, and the last one is not seen empty yet.
  if (inUse(cwd)) throw new CliError("crashed", `${NO_JOB}: the last one is still in use`);
  let box: LeftBox | undefined;
  /** Its real path, as Windows names it for a process. */
  const bin = attempt(() => realpathSync.native(command)) || command;
  const prepare = (made: Box) => noteBox(cwd, (box = { ...made, bin }));
  try {
    const job = await startJob(windowsHost(), command, args, { cwd, env, endMs: DEAD_WAIT_MS, prepare });
    // Only one more thing to go by. Without it the box is still found by its name.
    attempt(() => (noteBox(cwd, { ...box!, childPid: job.pid, childStart: job.started }), ""));
    return job;
  } catch (err) {
    if (!(err instanceof JobError)) throw err;
    if (err.unsure) kept.add(cwd);
    throw err.step.startsWith("CreateProcessW") ? notFound(err.step) : new CliError("crashed", `${NO_JOB}: ${err.step}`);
  }
}

/** One program in a folder from withJobDir. Its whole process group has ended when this returns. */
export async function runCli<T>({ jobDir, bin, args, timeoutMs, extraEnv, session }: CliRun<T>): Promise<T> {
  let pid: number | undefined;
  let timer: NodeJS.Timeout | undefined;
  const { promise: failed, reject: fail } = Promise.withResolvers<never>();
  failed.catch(() => {});
  try {
    const env = childEnv(process.env);
    const { command, argsPrefix } = resolveCommand(bin, env);
    const program = await (WINDOWS ? startBoxed : startGroup)(command, [...argsPrefix, ...args], { cwd: jobDir, env: { ...env, ...extraEnv } });
    void program.broken?.then((err) => fail(new CliError(["ENOENT", "EACCES"].includes(err.code ?? "") ? "not_found" : "crashed", reasonOf(err))));
    pid = program.pid;
    if (pid) {
      const id = pid;
      live.set(id, { jobDir, end: program.end });
      if (!WINDOWS) noteOwner(jobDir, id, argsPrefix[0] ?? command);
      // The program itself is done: whatever it started and left behind ends
      // too, and with it the last hold on the pipes.
      void program.exited.then(() => killGroup(id));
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
      if (pid && WINDOWS) void killGroup(pid);
      else if (pid) signalGroup(pid, "SIGKILL");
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
    const closed = program.closed.then((code): CliEnd => {
      take(rest);
      return { code, stderr };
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
    if (pid) await killGroup(pid);
  }
}
