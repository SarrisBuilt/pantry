"use client";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";

export type Progress = {
  active: boolean;
  kind: "stage" | "scout" | "plan" | "match" | null;
  phase: string;
  phaseNum: number;
  phaseCount: number;
  step: number;
  total: number;
  subStep: number;
  subTotal: number;
  detail: string;
  startedAt: number;
  cancelRequested: boolean;
  finishedAt: number;
};

const KIND_LABEL: Record<string, string> = {
  scout: "Price check",
  plan: "Smart plan",
  stage: "Cart filling",
  match: "Store finder",
};

// Overall fraction across phases -> steps -> sub-steps. Honest math: each
// phase is an equal slice, the current phase advances by step/total, and the
// in-flight step advances by subStep/subTotal.
export function overallFraction(p: Progress): number | null {
  if (p.phaseCount <= 0) return p.total > 0 ? p.step / p.total : null;
  const subFrac = p.subTotal > 0 ? Math.min(1, p.subStep / p.subTotal) : 0;
  // With sub-progress, step is the 1-based store currently in flight; without
  // it, step counts completed units (prices read, items added).
  const phaseFrac =
    p.total > 0
      ? Math.min(1, p.subTotal > 0 ? (Math.max(0, p.step - 1) + subFrac) / p.total : p.step / p.total)
      : subFrac;
  return Math.min(1, (Math.max(0, p.phaseNum - 1) + phaseFrac) / p.phaseCount);
}

function elapsedLabel(startedAt: number): string {
  if (!startedAt) return "";
  const s = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

// Poll /api/progress every `everyMs` while enabled.
function usePolledProgress(enabled: boolean, everyMs: number): Progress | null {
  const [progress, setProgress] = useState<Progress | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    const tick = async () => {
      try {
        const res = await fetch("/api/progress", { cache: "no-store" });
        if (!res.ok) return;
        const p = (await res.json()) as Progress;
        if (!stop) setProgress(p);
      } catch {
        /* transient poll failure: keep the last state */
      }
    };
    void tick();
    const id = setInterval(tick, everyMs);
    return () => {
      stop = true;
      clearInterval(id);
      setProgress(null);
    };
  }, [enabled, everyMs]);

  return progress;
}

/** The run in flight, watched while the caller's own action is pending. */
export function useBotProgress(pending: boolean): Progress | null {
  const progress = usePolledProgress(pending, 1200);
  return progress?.active ? progress : null;
}

// Determinate bar when any counter is known; indeterminate shimmer otherwise.
export function BotProgressBar({ progress }: { progress: Progress }) {
  const frac = overallFraction(progress);
  const pct = frac != null ? Math.round(frac * 100) : null;

  const phaseLine = [
    progress.phaseCount > 1 && progress.phase
      ? `${progress.phase} (${progress.phaseNum}/${progress.phaseCount})`
      : progress.phase,
    progress.total > 0 ? `${progress.step}/${progress.total}` : "",
    progress.subTotal > 0 ? `item ${Math.min(progress.subStep + 1, progress.subTotal)}/${progress.subTotal}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="grid gap-1.5">
      <div
        role="progressbar"
        aria-label="Progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct ?? undefined}
        className="h-1.5 overflow-hidden rounded-full bg-bg-4"
      >
        {pct != null ? (
          <div className="h-full rounded-full bg-brand transition-[width] duration-500 ease-out" style={{ width: `${Math.max(pct, 4)}%` }} />
        ) : (
          <div className="bot-sweep h-full rounded-full bg-warn" />
        )}
      </div>
      <p className="text-xs text-text-2 wrap-anywhere">
        {pct != null && <b className="font-mono font-semibold tabular-nums text-text-1">{pct}% </b>}
        {phaseLine && `${phaseLine} · `}
        {progress.detail || "working…"}
        {progress.startedAt > 0 && (
          <span className="text-text-3">
            {" · "}
            <span className="font-mono tabular-nums">{elapsedLabel(progress.startedAt)}</span>
          </span>
        )}
      </p>
    </div>
  );
}

// Cancel is cooperative: the run stops before its next item and leaves every cart
// exactly as it is.
function CancelButton({ progress }: { progress: Progress }) {
  const [clicked, setClicked] = useState(false);
  const cancelling = clicked || progress.cancelRequested;

  return (
    <button
      type="button"
      disabled={cancelling}
      onClick={() => {
        setClicked(true);
        void fetch("/api/progress/cancel", { method: "POST" })
          .then((r) => r.ok || setClicked(false))
          .catch(() => setClicked(false));
      }}
      className="btn btn-sm btn-danger shrink-0"
    >
      {cancelling ? "Cancelling…" : "Cancel"}
    </button>
  );
}

// Always-on status strip mounted in the layout: shows any in-flight bot run
// no matter which page you're on or who started it, so a run is never a
// black box and you can see when the browser frees up. Also reloads the page's data
// when a run ends, whoever started it.
export function GlobalBotStatus() {
  const progress = usePolledProgress(true, 2000);
  const router = useRouter();
  const finishedAt = progress?.finishedAt;
  const seen = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (finishedAt === undefined) return;
    if (seen.current !== undefined && seen.current !== finishedAt) router.refresh();
    seen.current = finishedAt;
  }, [finishedAt, router]);
  if (!progress?.active) return null;

  return (
    <div className="bot-pill glass-pop fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] left-1/2 z-50 w-[min(560px,calc(100vw-2rem))] -translate-x-1/2 rounded-2xl border border-line-strong px-4 py-3 shadow-[var(--hi),var(--shadow-md)] md:bottom-5">
      <div className="mb-2 flex items-center gap-2.5">
        <Loader2 className="size-4 shrink-0 animate-spin text-brand" />
        <p className="min-w-0 flex-1 text-sm font-semibold">
          {progress.cancelRequested
            ? `Stopping ${(KIND_LABEL[progress.kind ?? ""] ?? "the run").toLowerCase()} after this item`
            : `${KIND_LABEL[progress.kind ?? ""] ?? "Browser"} running`}
          {!progress.cancelRequested && <span className="hidden font-normal text-text-3 sm:inline"> (one run at a time)</span>}
        </p>
        <CancelButton progress={progress} />
      </div>
      <BotProgressBar progress={progress} />
    </div>
  );
}
