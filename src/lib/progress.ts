import "server-only";

// Live progress of the (single) in-flight bot run, polled by the dashboard so
// the buttons show movement instead of freezing for the minute or so the browser
// takes. One run at a time (see acquireBotLock), so one slot is enough. Kept on globalThis so the server action
// module and the /api/progress route handler share the same instance even if
// the bundler duplicates this module.
//
// Two levels: phases (1..phaseCount, e.g. scouting -> optimizing) each with a
// step/total (per link, per store), and an optional sub step/total for nested
// work (per item within a store while staging). The client computes an overall
// percentage from the three levels.
export type BotProgress = {
  active: boolean;
  kind: "stage" | "scout" | "plan" | "match" | null;
  // Human phase label ("Scouting prices") and its position in the run.
  phase: string;
  phaseNum: number;
  phaseCount: number;
  // Progress within the phase (0 total = indeterminate).
  step: number;
  total: number;
  // Nested progress (e.g. items within the store currently being staged).
  subStep: number;
  subTotal: number;
  // What the bot is doing right now ("adding Tomato").
  detail: string;
  startedAt: number;
  // Cancel was pressed. The bot checks this between items and stops there,
  // rather than being killed mid-click. Carts are left exactly as they are.
  cancelRequested: boolean;
  // When the last run ended; open pages reload their data when it changes.
  finishedAt: number;
};

const idle: BotProgress = {
  active: false,
  kind: null,
  phase: "",
  phaseNum: 0,
  phaseCount: 0,
  step: 0,
  total: 0,
  subStep: 0,
  subTotal: 0,
  detail: "",
  startedAt: 0,
  cancelRequested: false,
  finishedAt: 0,
};

const g = globalThis as typeof globalThis & { __botProgress?: BotProgress };
g.__botProgress ??= { ...idle };

export function getProgress(): BotProgress {
  return g.__botProgress!;
}

export function startProgress(
  kind: NonNullable<BotProgress["kind"]>,
  detail: string,
  opts: { phase?: string; phaseCount?: number; total?: number } = {},
): void {
  Object.assign(g.__botProgress!, {
    ...idle,
    finishedAt: g.__botProgress!.finishedAt,
    active: true,
    kind,
    detail,
    phase: opts.phase ?? "",
    phaseNum: opts.phase ? 1 : 0,
    phaseCount: opts.phaseCount ?? 0,
    total: opts.total ?? 0,
    startedAt: Date.now(),
  });
}

export type ProgressPatch = Partial<
  Pick<BotProgress, "phase" | "phaseNum" | "step" | "total" | "subStep" | "subTotal" | "detail">
>;

export function updateProgress(patch: ProgressPatch): void {
  const p = g.__botProgress!;
  // Entering a new phase resets the counters unless the patch sets them,
  // so a stale 18/21 from scouting never shows under "Staging carts".
  if (patch.phase && patch.phase !== p.phase) {
    Object.assign(p, { step: 0, total: 0, subStep: 0, subTotal: 0 });
  }
  Object.assign(p, patch);
}

export function endProgress(): void {
  Object.assign(g.__botProgress!, idle, { finishedAt: Date.now() });
}

// Single-flight lock for bot runs started by this process: it keeps the page,
// the price cron and the progress slot in step. Scripts and other processes are
// kept out by the file lock in browser-lock.mjs, which guards the profile.
const gl = globalThis as typeof globalThis & { __botLock?: boolean };

export function acquireBotLock(): boolean {
  if (gl.__botLock) return false;
  gl.__botLock = true;
  return true;
}

export function releaseBotLock(): void {
  gl.__botLock = false;
}

// Cooperative cancel: flips the flag on the live run; the bot notices at the
// next between-item checkpoint. No-op when nothing is running.
export function requestCancel(): boolean {
  const p = g.__botProgress!;
  if (!p.active) return false;
  p.cancelRequested = true;
  p.detail = "stopping after the current item";
  return true;
}

export function isCancelRequested(): boolean {
  return g.__botProgress!.cancelRequested;
}
