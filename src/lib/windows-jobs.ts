// Starts programs on Windows inside a job object: a box that the system keeps
// around a program and everything it starts, also after the program itself has
// ended and wherever its children went. A box can be ended as a whole, says when
// it is empty, and is ended by the system when its last owner is gone. It has a
// name, by which the next server finds one that was left behind all the same.
//
// Node cannot make one. Windows PowerShell, which is part of Windows, can: one
// hidden copy per server runs the small C# class below, compiled in memory. It gets
// no question and no answer of a CLI to see: those go through pipes between Node
// and the program. Without it nothing is started. Node built-ins only.
import type { ChildProcess } from "node:child_process";
import type { Server, Socket } from "node:net";

// Loaded this way for the reason given in cli-exec.ts.
const { spawn } = process.getBuiltinModule("node:child_process");
const { randomUUID } = process.getBuiltinModule("node:crypto");
const { createServer } = process.getBuiltinModule("node:net");

/**
 * It reads one order per line, and writes one line per event. Text is in base64.
 * Orders: "spawn id name program commandline folder environment in out err", "kill
 * id milliseconds" and "recover id milliseconds", with "name helper created child
 * created program" for each box of a dead server. Events: "ready pid created",
 * "spawned id pid created", "failed id step error", "exit id code", "killed id 1",
 * or 0 when something is still in there, and "recovered id" with "ok" or the
 * problem for each box. "created" is when a process was made, in steps of 100 ns.
 *
 * The program is made inside its box, so there is no moment in which it is outside
 * and could be left behind. It is suspended until the time it was made is known. It
 * gets the three pipes and no other handle. The handle of the program stays open as long as
 * the box, so that its number is not given out again.
 *
 * Recover ends nothing by its number. Hold opens a process and looks at it through
 * the handle: when it was made, and from which file. As long as that handle is open
 * its number is taken, and ending goes through the handle too, so there is no moment
 * in which another process could be in its place. First the old helpers are stopped
 * where they are, so that none can make another box. Then each box is ended and
 * seen empty, whether its first program is still there or not, and only then the
 * helpers go: Windows ends the boxes of a helper with it, but would not say when.
 *
 * Written for the C# 5 compiler that comes with Windows, without line comments: it
 * is sent as one line.
 */
export const JOB_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class PantryJobs {
  [StructLayout(LayoutKind.Sequential)]
  struct SecurityAttributes { public int Length; public IntPtr Descriptor; public int Inherit; }
  [StructLayout(LayoutKind.Sequential)]
  struct StartupInfoEx {
    public int Size; public IntPtr Reserved, Desktop, Title;
    public int X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
    public short ShowWindow, Reserved2Size;
    public IntPtr Reserved2, StdIn, StdOut, StdErr, Attributes;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo { public IntPtr Process, Thread; public int ProcessId, ThreadId; }
  [StructLayout(LayoutKind.Sequential)]
  struct Limits {
    public long ProcessTime, JobTime; public uint Flags; public UIntPtr MinSet, MaxSet; public uint Active;
    public UIntPtr Affinity; public uint Priority, Scheduling;
    public ulong Io1, Io2, Io3, Io4, Io5, Io6;
    public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
  }

  const string K = "kernel32.dll";
  [DllImport(K, SetLastError = true, ExactSpelling = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObjectW(IntPtr security, string name);
  [DllImport(K, SetLastError = true, ExactSpelling = true, CharSet = CharSet.Unicode)]
  static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);
  [DllImport(K, SetLastError = true, ExactSpelling = true)]
  static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits info, int size);
  [DllImport(K, SetLastError = true, ExactSpelling = true)]
  static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr info, int size, IntPtr used);
  [DllImport(K, SetLastError = true, ExactSpelling = true)]
  static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport(K, SetLastError = true, ExactSpelling = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateFileW(string name, uint access, uint share, ref SecurityAttributes security, uint how, uint flags, IntPtr template);
  [DllImport(K, SetLastError = true, ExactSpelling = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport(K, SetLastError = true, ExactSpelling = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr used);
  [DllImport(K, ExactSpelling = true)]
  static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport(K, SetLastError = true, ExactSpelling = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string program, StringBuilder line, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string folder, ref StartupInfoEx startup, out ProcessInfo info);
  [DllImport(K, SetLastError = true, ExactSpelling = true)]
  static extern bool GetProcessTimes(IntPtr process, out long created, out long ended, out long kernel, out long user);
  [DllImport(K, SetLastError = true, ExactSpelling = true)]
  static extern uint ResumeThread(IntPtr thread);
  [DllImport(K, SetLastError = true, ExactSpelling = true)]
  static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport(K, SetLastError = true, ExactSpelling = true)]
  static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport(K, SetLastError = true, ExactSpelling = true)]
  static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport(K, SetLastError = true, ExactSpelling = true)]
  static extern bool CloseHandle(IntPtr handle);
  [DllImport(K, SetLastError = true, ExactSpelling = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport(K, ExactSpelling = true)]
  static extern IntPtr GetCurrentProcess();
  [DllImport(K, ExactSpelling = true)]
  static extern int GetCurrentProcessId();
  [DllImport(K, SetLastError = true, ExactSpelling = true)]
  static extern bool ProcessIdToSessionId(int pid, out int session);
  [DllImport(K, SetLastError = true, ExactSpelling = true, CharSet = CharSet.Unicode)]
  static extern bool QueryFullProcessImageNameW(IntPtr process, uint form, StringBuilder name, ref int size);
  [DllImport("ntdll.dll", ExactSpelling = true)]
  static extern int NtSuspendProcess(IntPtr process);

  sealed class Failure : Exception {
    public readonly int Code;
    public Failure(string step, int code) : base(step) { Code = code; }
  }
  sealed class Job { public IntPtr Box, Process; public Thread Watcher; }
  sealed class Left { public string Name, Program, Problem; public int Helper, Child; public long HelperMade, ChildMade; public IntPtr Held; public bool Mine; }

  static readonly IntPtr None = new IntPtr(-1);
  static readonly Dictionary<string, Job> jobs = new Dictionary<string, Job>();
  static readonly object writing = new object();
  static Stream output;

  static void Say(string line) {
    byte[] bytes = Encoding.UTF8.GetBytes(line + "\n");
    lock (writing) {
      try { output.Write(bytes, 0, bytes.Length); output.Flush(); }
      catch (IOException) { Environment.Exit(1); }
    }
  }
  static void Must(bool worked, string step) {
    if (!worked) throw new Failure(step, Marshal.GetLastWin32Error());
  }
  static string Text(string field) { return Encoding.UTF8.GetString(Convert.FromBase64String(field)); }
  static Thread Start(ThreadStart work) {
    Thread thread = new Thread(work);
    thread.IsBackground = true;
    thread.Start();
    return thread;
  }

  public static void Run(TextReader input, Stream events) {
    output = events;
    Say("ready " + GetCurrentProcessId() + " " + Made(GetCurrentProcess()));
    string line;
    while ((line = input.ReadLine()) != null) {
      string[] w = line.Split(' ');
      if (w[0] == "spawn" && w.Length == 10) Spawn(w);
      else if (w[0] == "kill" && w.Length == 3) Start(delegate { Kill(w[1], int.Parse(w[2])); });
      else if (w[0] == "recover" && w.Length % 6 == 3) Start(delegate { Recover(w); });
    }
  }

  static long Made(IntPtr process) {
    long created, ended, kernel, user;
    Must(GetProcessTimes(process, out created, out ended, out kernel, out user), "GetProcessTimes");
    return created;
  }

  static void Spawn(string[] w) {
    string id = w[1];
    Job job = new Job();
    ProcessInfo made = new ProcessInfo();
    IntPtr[] std = { None, None, None };
    IntPtr list = IntPtr.Zero, handles = IntPtr.Zero, environment = IntPtr.Zero;
    bool listed = false;
    try {
      SecurityAttributes inherit = new SecurityAttributes();
      inherit.Length = Marshal.SizeOf(typeof(SecurityAttributes));
      inherit.Inherit = 1;
      for (int i = 0; i < 3; i++) {
        /* read and change its mode, or write and look at its mode: what Node gives a child of its own */
        std[i] = CreateFileW(Text(w[7 + i]), i == 0 ? 0x80000100u : 0x40000080u, 0, ref inherit, 3, 0, IntPtr.Zero);
        Must(std[i] != None, "CreateFileW");
      }

      job.Box = CreateJobObjectW(IntPtr.Zero, Text(w[2]));
      /* ERROR_ALREADY_EXISTS: somebody else's box */
      Must(job.Box != IntPtr.Zero && Marshal.GetLastWin32Error() != 183, "CreateJobObjectW");
      Limits limits = new Limits();
      limits.Flags = 0x2000; /* KILL_ON_JOB_CLOSE, and nothing that lets a child out */
      Must(SetInformationJobObject(job.Box, 9, ref limits, Marshal.SizeOf(typeof(Limits))), "SetInformationJobObject");

      IntPtr size = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
      list = Marshal.AllocHGlobal(size);
      Must(InitializeProcThreadAttributeList(list, 2, 0, ref size), "InitializeProcThreadAttributeList");
      listed = true;
      /* the pipes, then the box: read by CreateProcessW, so kept until after it */
      handles = Marshal.AllocHGlobal(4 * IntPtr.Size);
      Marshal.Copy(std, 0, handles, 3);
      IntPtr box = IntPtr.Add(handles, 3 * IntPtr.Size);
      Marshal.WriteIntPtr(box, job.Box);
      /* PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_JOB_LIST */
      Must(UpdateProcThreadAttribute(list, 0, new IntPtr(0x20002), handles, new IntPtr(3 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute");
      Must(UpdateProcThreadAttribute(list, 0, new IntPtr(0x2000D), box, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute");

      StartupInfoEx startup = new StartupInfoEx();
      startup.Size = Marshal.SizeOf(typeof(StartupInfoEx));
      startup.Flags = 0x100; /* STARTF_USESTDHANDLES */
      startup.StdIn = std[0]; startup.StdOut = std[1]; startup.StdErr = std[2];
      startup.Attributes = list;
      environment = Marshal.StringToHGlobalUni(Text(w[6]));
      /* CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, CREATE_NO_WINDOW */
      Must(CreateProcessW(Text(w[3]), new StringBuilder(Text(w[4])), IntPtr.Zero, IntPtr.Zero, true, 0x4u | 0x400u | 0x80000u | 0x8000000u, environment, Text(w[5]), ref startup, out made), "CreateProcessW");
      /* made, and not running yet */
      job.Process = made.Process;
      long created = Made(made.Process);
      Must(ResumeThread(made.Thread) != 0xFFFFFFFFu, "ResumeThread");
      lock (jobs) jobs[id] = job;
      Say("spawned " + id + " " + made.ProcessId + " " + created);
      job.Watcher = Start(delegate {
        uint code;
        WaitForSingleObject(job.Process, 0xFFFFFFFFu);
        Say("exit " + id + " " + (GetExitCodeProcess(job.Process, out code) ? code.ToString() : "1"));
      });
    } catch (Exception e) {
      Failure failure = e as Failure;
      if (made.Process != IntPtr.Zero) {
        TerminateProcess(made.Process, 1);
        WaitForSingleObject(made.Process, 5000);
        CloseHandle(made.Process);
      }
      if (job.Box != IntPtr.Zero) CloseHandle(job.Box);
      Say("failed " + id + " " + (failure == null ? e.GetType().Name : failure.Message) + " " + (failure == null ? 0 : failure.Code));
    } finally {
      foreach (IntPtr handle in std) if (handle != None) CloseHandle(handle);
      if (made.Thread != IntPtr.Zero) CloseHandle(made.Thread);
      if (listed) DeleteProcThreadAttributeList(list);
      Marshal.FreeHGlobal(list);
      Marshal.FreeHGlobal(handles);
      Marshal.FreeHGlobal(environment);
    }
  }

  static int Inside(IntPtr box) {
    IntPtr info = Marshal.AllocHGlobal(4096);
    try {
      /* JobObjectBasicProcessIdList starts with how many there are, also when they do not all fit (ERROR_MORE_DATA) */
      Marshal.WriteInt32(info, -1);
      bool told = QueryInformationJobObject(box, 3, info, 4096, IntPtr.Zero) || Marshal.GetLastWin32Error() == 234;
      return told ? Marshal.ReadInt32(info) : -1;
    } finally { Marshal.FreeHGlobal(info); }
  }

  /* Again and again, for what was just being started in there */
  static bool Empty(IntPtr box, int ms) {
    DateTime end = DateTime.UtcNow.AddMilliseconds(ms);
    while (true) {
      TerminateJobObject(box, 1);
      if (Inside(box) == 0) return true;
      if (DateTime.UtcNow >= end) return false;
      Thread.Sleep(5);
    }
  }

  static void Kill(string id, int ms) {
    Job job;
    lock (jobs) if (!jobs.TryGetValue(id, out job)) job = null;
    bool empty = false;
    if (job != null) {
      empty = Empty(job.Box, ms) && WaitForSingleObject(job.Process, (uint)ms) == 0;
      if (empty) {
        lock (jobs) jobs.Remove(id);
        while (job.Watcher == null) Thread.Sleep(1);
        job.Watcher.Join();
        CloseHandle(job.Process);
        CloseHandle(job.Box);
      }
    }
    Say("killed " + id + " " + (empty ? 1 : 0));
  }

  static string Program(IntPtr process) {
    StringBuilder name = new StringBuilder(32768);
    int size = name.Capacity;
    Must(QueryFullProcessImageNameW(process, 0, name, ref size), "QueryFullProcessImageNameW");
    return name.ToString();
  }

  /* An open handle to a process that is running and exactly the one that is meant. Zero when that one is gone */
  static IntPtr Hold(int pid, long made, string program, uint more) {
    /* SYNCHRONIZE, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE */
    IntPtr process = OpenProcess(0x100000u | 0x1000u | 0x1u | more, false, pid);
    if (process == IntPtr.Zero) {
      Must(Marshal.GetLastWin32Error() == 87, "OpenProcess"); /* ERROR_INVALID_PARAMETER: nobody has that number */
      return IntPtr.Zero;
    }
    bool keep = false;
    try {
      if (Made(process) != made || WaitForSingleObject(process, 0) == 0) return IntPtr.Zero;
      if (!string.Equals(Program(process), program, StringComparison.OrdinalIgnoreCase)) throw new Failure("AnotherProgram", 0);
      keep = true;
      return process;
    } finally { if (!keep) CloseHandle(process); }
  }

  /* Through the handle, whoever may have the number later */
  static void End(IntPtr process, int ms) {
    bool asked = TerminateProcess(process, 1);
    int error = Marshal.GetLastWin32Error();
    if (WaitForSingleObject(process, asked ? (uint)ms : 0) != 0) throw new Failure("TerminateProcess", asked ? 0 : error);
  }

  static void Sweep(Left left, int ms) {
    /* JOB_OBJECT_QUERY, JOB_OBJECT_TERMINATE */
    IntPtr box = OpenJobObjectW(0x4u | 0x8u, false, left.Name);
    if (box == IntPtr.Zero) {
      Must(Marshal.GetLastWin32Error() == 2, "OpenJobObjectW"); /* ERROR_FILE_NOT_FOUND: there is none any more */
      return;
    }
    try { if (!Empty(box, ms)) throw new Failure("NotEmpty", 0); }
    finally { CloseHandle(box); }
  }

  /* What does not work is the problem of that box, and does not keep the rest from being ended */
  static void Try(Left left, Action step) {
    if (left.Mine) return;
    try { step(); }
    catch (Exception e) {
      Failure failure = e as Failure;
      if (left.Problem == null) left.Problem = failure == null ? e.GetType().Name : failure.Message + "-" + failure.Code;
    }
  }

  static void Recover(string[] w) {
    int ms = int.Parse(w[2]);
    List<Left> all = new List<Left>();
    for (int i = 3; i < w.Length; i += 6) {
      Left left = new Left();
      all.Add(left);
      left.Name = Text(w[i]);
      left.Helper = int.Parse(w[i + 1]); left.HelperMade = long.Parse(w[i + 2]);
      left.Child = int.Parse(w[i + 3]); left.ChildMade = long.Parse(w[i + 4]);
      left.Program = Text(w[i + 5]);
    }
    foreach (Left each in all) {
      Left left = each;
      Try(left, delegate {
        /* its box is one of a server that is alive */
        left.Mine = left.Helper == GetCurrentProcessId() && left.HelperMade == Made(GetCurrentProcess());
        if (left.Mine) throw new Failure("Itself", 0);
        left.Held = Hold(left.Helper, left.HelperMade, Program(GetCurrentProcess()), 0x800u); /* PROCESS_SUSPEND_RESUME */
        if (left.Held == IntPtr.Zero) return;
        int error = NtSuspendProcess(left.Held);
        if (error != 0) throw new Failure("NtSuspendProcess", error);
        /* names of boxes are kept per session, so one of another session would only look gone */
        int here, there;
        Must(ProcessIdToSessionId(GetCurrentProcessId(), out here) && ProcessIdToSessionId(left.Helper, out there) && here == there, "AnotherSession");
      });
    }
    foreach (Left each in all) { Left left = each; Try(left, delegate { Sweep(left, ms); }); }
    foreach (Left each in all) { Left left = each; Try(left, delegate { if (left.Held != IntPtr.Zero) End(left.Held, ms); }); }
    string said = "recovered " + w[1];
    foreach (Left each in all) {
      Left left = each;
      Try(left, delegate {
        IntPtr child = left.Child == 0 ? IntPtr.Zero : Hold(left.Child, left.ChildMade, left.Program, 0);
        if (child == IntPtr.Zero) return;
        try { End(child, ms); } finally { CloseHandle(child); }
      });
      Try(left, delegate { Sweep(left, ms); });
      if (left.Held != IntPtr.Zero) CloseHandle(left.Held);
      said += " " + (left.Problem ?? "ok");
    }
    Say(said);
  }
}
`;

/** Its first line of input is the class above. What goes wrong is told by name only. */
const BOOT =
  "$ErrorActionPreference = 'Stop'; $env:PSModulePath = $PSHOME + '\\Modules'; " +
  "try { $in = New-Object IO.StreamReader([Console]::OpenStandardInput(), (New-Object Text.UTF8Encoding $false)); " +
  "Add-Type -TypeDefinition ($in.ReadLine()) -Language CSharp -IgnoreWarnings; " +
  "[PantryJobs]::Run($in, [Console]::OpenStandardOutput()) } " +
  "catch { [Console]::Out.WriteLine('broken - ' + ($_.FullyQualifiedErrorId -replace '[^\\w.,-]', '')) }";

const READY_MS = 30_000; // compiling takes about a second, on a busy machine more
const ANSWER_MS = 15_000;
const TOO_SLOW = "powershell is too slow";

/** `step` is what did not work. `unsure`: the program may have been started, and was not seen to end. */
export class JobError extends Error {
  step: string;
  unsure: boolean;
  constructor(step: string, unsure = false) {
    super(step);
    this.step = step;
    this.unsure = unsure;
  }
}

/** Resolves to undefined when it takes longer than that. */
async function within<T>(ms: number, p: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<undefined>((r) => (timer = setTimeout(r, ms, undefined)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** A process, as Windows tells it from every other one there ever was: by its number and the exact time it was made. */
type Process = { pid: number; started: string };

type Helper = {
  /** Resolves to why, when it does not get ready. */
  ready: Promise<Process | string>;
  /** Who hears about a job. Gets ["lost", id, why] when the helper is gone. */
  listeners: Map<string, (words: string[]) => void>;
  send: (...words: (string | number)[]) => void;
  /** Node waits for the helper while it has jobs, and does not otherwise. */
  hold: (by: 1 | -1) => void;
  idle: () => boolean;
  drop: (why: string) => void;
};
// On globalThis because Next can load this module more than once.
const shared = globalThis as typeof globalThis & { __pantryJobs?: Helper };

/** `source`: for tests only, a JOB_SOURCE that breaks down at some point. */
export type JobHost = { powershell: string; env: NodeJS.ProcessEnv; source?: string };

function startHelper({ powershell, env, source = JOB_SOURCE }: JobHost): Helper {
  const child: ChildProcess = spawn(powershell, ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-Command", BOOT], {
    env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  const input = child.stdin as Socket, output = child.stdout as Socket;
  const ready = Promise.withResolvers<Process | string>();
  const listeners: Helper["listeners"] = new Map();
  let jobs = 0;

  const helper: Helper = {
    ready: ready.promise,
    listeners,
    send: (...words) => void input.write(`${words.join(" ")}\n`),
    hold(by) {
      jobs += by;
      for (const part of [child, input, output]) part[jobs ? "ref" : "unref"]?.();
    },
    idle: () => jobs === 0,
    drop(why) {
      if (shared.__pantryJobs === helper) shared.__pantryJobs = undefined; // the next job gets a new one
      process.off("exit", end);
      child.kill(); // and with it every box it holds
      ready.resolve(why);
      for (const [id, tell] of [...listeners]) tell(["lost", id, why]);
      listeners.clear();
    },
  };
  const end = () => void child.kill();
  process.on("exit", end);
  child.on("error", (err: NodeJS.ErrnoException) => helper.drop(`powershell ${err.code ?? "error"}`));
  child.on("exit", () => helper.drop("powershell ended"));
  input.on("error", () => {}); // it has ended, which is heard above

  let rest = "";
  output.setEncoding("utf8").on("data", (text: string) => {
    const lines = (rest + text).split(/\r?\n/);
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const words = line.replace(/^﻿/, "").split(" ");
      if (words[0] === "ready") ready.resolve({ pid: Number(words[1]), started: words[2] });
      else if (words[0] === "broken") helper.drop(`powershell ${words[2]?.slice(0, 100) || "failed"}`);
      else listeners.get(words[1])?.(words);
    }
  });
  input.write(`${source.trim().replace(/\s*\n\s*/g, " ")}\n`);
  return helper;
}

/** The helper once it is ready, held. Rejects with a JobError. */
async function getHelper(host: JobHost) {
  const helper = (shared.__pantryJobs ??= startHelper(host));
  helper.hold(1);
  const ready = (await within(READY_MS, helper.ready)) ?? TOO_SLOW;
  if (typeof ready !== "string") return { helper, self: ready };
  if (ready === TOO_SLOW) helper.drop(ready);
  helper.hold(-1);
  throw new JobError(ready);
}
/** Ends the helper, unless a job needs it. The next job gets a new one. */
export const endIdleHelper = () => {
  if (shared.__pantryJobs?.idle()) shared.__pantryJobs.drop("not needed");
};

/**
 * One end of a pipe for the program, under a name nobody can guess. Names can be
 * listed, though: `alone` is false when anybody else came by before the program.
 */
async function openPipe(name: string) {
  const server: Server = createServer();
  server.maxConnections = 1;
  let seen = 0;
  const socket = new Promise<Socket>((resolve) => {
    server.on("connection", (s) => {
      s.on("error", () => {}); // the other end is gone, which its exit tells
      if (++seen === 1) resolve(s);
      else s.destroy();
    });
  });
  server.on("drop", () => void seen++);
  await new Promise<void>((resolve, reject) => void server.once("error", reject).listen(name, resolve));
  return { name, server, socket, alone: () => seen === 1 };
}

/** One argument the way programs on Windows take their command line apart. */
export const quoteArg = (arg: string) =>
  arg && !/[\s"]/.test(arg) ? arg : `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;

const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/** What the next server needs to find a box again. Times as text: they do not fit a number. */
export type Box = { jobName: string; helperPid: number; helperStart: string };
export type LeftBox = Box & { bin: string; childPid?: number; childStart?: string };

export type Job = Process & {
  stdin: Socket;
  stdout: Socket;
  stderr: Socket;
  /** The program itself has ended. What it started may go on, until end(). */
  exited: Promise<number | null>;
  /** The same, and all output has been read. */
  closed: Promise<number | null>;
  /** Ends everything in the box. True once the box was seen empty. */
  end: () => Promise<boolean>;
};

type JobOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  endMs: number;
  /** Gets the box before there is one. Nothing is started when it throws. */
  prepare: (box: Box) => void;
};

/** Starts `command`, a full path, in a box of its own. Rejects with a JobError. */
export async function startJob(host: JobHost, command: string, args: string[], { cwd, env, endMs, prepare }: JobOptions): Promise<Job> {
  const variables = Object.entries(env).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a.toUpperCase() < b.toUpperCase() ? -1 : 1));
  const line = [`"${command}"`, ...args.map(quoteArg)].join(" ");
  if ([command, cwd, line, ...variables.flat()].some((s) => s!.includes("\0"))) throw new JobError("a zero in an argument");

  const { helper, self } = await getHelper(host);
  const id = randomUUID();
  const jobName = `Local\\pantry-job-${id}`;
  const told = { spawned: Promise.withResolvers<string[]>(), exit: Promise.withResolvers<number | null>(), killed: Promise.withResolvers<boolean>() };
  const pipes: Awaited<ReturnType<typeof openPipe>>[] = [];
  let asked = false, ending: Promise<boolean> | undefined;

  const end = () =>
    (ending ??= (async () => {
      helper.send("kill", id, endMs);
      const empty = (await within(endMs + 2_000, told.killed.promise)) === true;
      helper.listeners.delete(id);
      told.exit.resolve(null); // in case it was never told
      for (const { socket } of pipes) void socket.then((s) => { if (!empty) s.destroy(); });
      helper.hold(-1);
      return empty;
    })());

  try {
    for (const name of ["in", "out", "err"]) pipes.push(await openPipe(`\\\\.\\pipe\\pantry-${process.pid}-${id}-${name}`));

    helper.listeners.set(id, (words) => {
      const [event, , a] = words;
      if (event === "spawned" || event === "failed" || event === "lost") told.spawned.resolve(words);
      if (event === "exit") told.exit.resolve(Number(a));
      if (event === "killed") told.killed.resolve(a === "1");
      if (event === "lost") {
        // Windows ends the box now, but nobody can see it empty.
        told.exit.resolve(null);
        told.killed.resolve(false);
      }
    });
    prepare({ jobName, helperPid: self.pid, helperStart: self.started });
    asked = true;
    helper.send("spawn", id, ...[jobName, command, line, cwd, variables.map(([k, v]) => `${k}=${v}\0`).join(""), ...pipes.map((p) => p.name)].map(base64));
    const answer = await within(ANSWER_MS, told.spawned.promise);
    if (!answer) helper.drop(TOO_SLOW);
    if (answer?.[0] === "failed") {
      asked = false; // it never ran
      throw new JobError(`${answer[2]} ${answer[3]}`);
    }
    if (answer?.[0] !== "spawned") throw new JobError(answer?.[2] ?? TOO_SLOW);
    const sockets = await within(ANSWER_MS, Promise.all(pipes.map((p) => p.socket)));
    if (!sockets || !pipes.every((p) => p.alone())) throw new JobError("somebody else at the pipes");
    for (const { server } of pipes) server.close();

    const [stdin, stdout, stderr] = sockets;
    // A pipe has no half that could be closed: all of it goes when everything is written.
    stdin.on("finish", () => stdin.destroy()).resume();
    const closed = (s: Socket) => new Promise((resolve) => (s.destroyed ? resolve(null) : s.once("close", resolve)));
    return {
      pid: Number(answer[2]), started: answer[3], stdin, stdout, stderr, end,
      exited: told.exit.promise,
      closed: Promise.all([told.exit.promise, closed(stdout), closed(stderr)]).then(([code]) => code),
    };
  } catch (err) {
    const sure = asked ? await end() : (helper.listeners.delete(id), helper.hold(-1), true);
    for (const { server, socket } of pipes) {
      server.close();
      void socket.then((s) => s.destroy());
    }
    throw new JobError(err instanceof JobError ? err.step : `preparing it: ${(err as NodeJS.ErrnoException).code ?? "error"}`, !sure);
  }
}

/**
 * Ends what is left of the boxes of dead servers, all in one go: several can have
 * the same helper. Resolves to a word for each: "ok" once nothing of it is left,
 * anything else when that is not certain. Rejects with a JobError.
 */
export async function recoverJobs(host: JobHost, boxes: LeftBox[], endMs: number): Promise<string[]> {
  const { helper } = await getHelper(host);
  const id = randomUUID();
  const told = Promise.withResolvers<string[]>();
  try {
    helper.listeners.set(id, told.resolve);
    const fields = boxes.flatMap((b) => [base64(b.jobName), b.helperPid, b.helperStart, b.childPid ?? 0, b.childStart ?? 0, base64(b.bin)]);
    helper.send("recover", id, endMs, ...fields);
    const [event, , ...words] = (await within(2_000 + 4 * endMs * boxes.length, told.promise)) ?? [];
    if (event !== "recovered" || words.length !== boxes.length) throw new JobError(event === "lost" ? words[0] : TOO_SLOW);
    return words;
  } finally {
    helper.listeners.delete(id);
    helper.hold(-1);
  }
}
