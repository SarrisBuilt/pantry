"use client";
import { useActionState } from "react";
import { AlertTriangle, CheckCircle2, ExternalLink } from "lucide-react";
import {
  planCartRunAction,
  stageCartRunAction,
  discardRunAction,
  type SmartRunResult,
} from "./actions";
import { useBotProgress, BotProgressBar } from "./BotProgress";
import type { Plan } from "@/lib/optimizer";
import type { VerifyStoreReport } from "@/lib/cart-run";
import { dollars as d, okText } from "./ui";

export type SmartRunData = {
  runId: number;
  status: string;
  error: string | null;
  plan: Plan;
  verify: VerifyStoreReport[] | null;
  cartLinks: { label: string; url: string }[];
};

const FINISHED: Record<string, { title: string; ok: boolean }> = {
  CONFIRMED: { title: "carts match the plan", ok: true },
  FAILED: { title: "needs attention", ok: false },
  CANCELLED: { title: "cancelled", ok: false },
};

function StatusIcon({ ok }: { ok: boolean }) {
  const Icon = ok ? CheckCircle2 : AlertTriangle;
  return <Icon className={`size-4 shrink-0 ${ok ? "text-ok" : "text-warn"}`} />;
}

// Plan → review the store split → fill the carts → report.
export function SmartRunCard({ current }: { current: SmartRunData | null }) {
  const [planState, planAction, planPending] = useActionState<SmartRunResult | null, FormData>(
    planCartRunAction,
    null,
  );
  const [stageState, stageAction, stagePending] = useActionState<SmartRunResult | null, FormData>(
    stageCartRunAction,
    null,
  );
  const pending = planPending || stagePending;
  const progress = useBotProgress(pending);

  const planned = current?.status === "PLANNED" ? current : null;
  const finished = current && FINISHED[current.status] ? current : null;

  // With a plan ready to fill, filling it is the main step and re-planning is not.
  const canFill = planned !== null && planned.plan.stores.length > 0;

  return (
    <div className="grid gap-3">
      <form action={planAction}>
        <button disabled={pending} aria-busy={planPending} className={`btn w-full ${canFill ? "btn-secondary" : "btn-primary"}`}>
          {planPending ? "Checking prices…" : "1 · Check prices and plan the carts"}
        </button>
      </form>
      {pending && progress && <BotProgressBar progress={progress} />}
      {planState && !planPending && (!planned || !planState.ok) && (
        <p role="status" className={`text-[0.8rem] ${okText(planState.ok)}`}>{planState.message}</p>
      )}

      {planned && (
        <div className="grid gap-3 border-t border-line pt-4">
          <div>
            <p className="text-xs font-medium text-text-3">Plan #{planned.runId} · estimated total</p>
            <p className="mt-0.5 font-mono text-3xl font-semibold tabular-nums tracking-tight">{d(planned.plan.totalCents)}</p>
            <p className="mt-1 font-mono text-[0.8rem] tabular-nums text-text-2">
              {d(planned.plan.itemsCents)} items + {d(planned.plan.feesCents)} fees
            </p>
          </div>
          <p className="text-[0.8rem] text-text-2">
            An estimate from the last prices read and the fees in your settings. Review it before filling the carts.
            Tax, tips and price changes are not included.
          </p>
          {planned.plan.error && <p className="text-[0.8rem] text-bad">{planned.plan.error}</p>}
          {planned.plan.stores.map((s) => (
            <div key={s.storeId} className="surface-raised p-3.5">
              <div className="flex items-baseline justify-between gap-3">
                <h3 className="min-w-0 text-sm font-semibold wrap-anywhere">{s.label}</h3>
                <span className="font-mono text-sm font-semibold tabular-nums">{d(s.totalCents)}</span>
              </div>
              {s.belowMinimum && (
                <p className="mt-1.5">
                  <span className="badge border-warn-line bg-warn-lo text-warn">below the store minimum</span>
                </p>
              )}
              <ul className="mt-2.5 grid gap-1.5 text-[0.8rem]">
                {s.lines.map((l) => (
                  <li key={l.itemId} className="flex items-baseline justify-between gap-3">
                    <span className="min-w-0 wrap-anywhere">
                      {l.name}{" "}
                      <span className="font-mono tabular-nums text-text-3">×{l.qty} at {d(l.unitPriceCents)}</span>
                    </span>
                    <span className="font-mono tabular-nums">{d(l.lineCents)}</span>
                  </li>
                ))}
              </ul>
              <dl className="mt-2.5 grid gap-1 border-t border-dashed border-line-strong pt-2.5 text-[0.8rem] text-text-3">
                {([["Items", s.subtotalCents], ["Delivery", s.deliveryFeeCents], ["Service", s.serviceFeeCents]] as const).map(([label, amount]) => (
                  <div key={label} className="flex justify-between gap-3">
                    <dt>{label}</dt>
                    <dd className="font-mono tabular-nums">{d(amount)}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
          {planned.plan.unassigned.length > 0 && (
            <p className="text-[0.8rem] text-warn">
              Not in the plan: {planned.plan.unassigned.map((u) => `${u.name} (${u.reason})`).join("; ")}
            </p>
          )}
          {planned.plan.relaxedMinimums && (
            <p className="text-[0.8rem] text-warn">
              A store is under its order minimum. Add items, or review the split yourself: the planner does not try every possible assignment.
            </p>
          )}
          <div className="flex gap-2">
            <form action={stageAction} className="flex-1" hidden={!canFill}>
              <input type="hidden" name="runId" value={planned.runId} />
              <button disabled={pending} aria-busy={stagePending} className="btn btn-primary w-full">
                {stagePending ? "Filling carts…" : "2 · Fill these carts"}
              </button>
            </form>
            <form action={discardRunAction}>
              <input type="hidden" name="runId" value={planned.runId} />
              <button disabled={pending} className="btn btn-danger">Discard</button>
            </form>
          </div>
        </div>
      )}
      {stageState && <p role="status" className={`text-[0.8rem] ${okText(stageState.ok)}`}>{stageState.message}</p>}

      {finished && (
        <div className={`surface-raised grid gap-2.5 p-3.5 ${FINISHED[finished.status].ok ? "border-brand-line" : "border-warn-line"}`}>
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <StatusIcon ok={FINISHED[finished.status].ok} />
            Run #{finished.runId}: {FINISHED[finished.status].title}
          </h3>
          {finished.error && <p className="text-[0.8rem] text-warn">{finished.error}</p>}
          {(finished.verify ?? []).map((r) => (
            <div key={r.storeId} className="flex gap-2 text-[0.8rem]">
              <span className="mt-0.5">
                <StatusIcon ok={r.ok} />
              </span>
              <div className="min-w-0">
                <span className="sr-only">{r.ok ? "Matched: " : "Needs attention: "}</span>
                <span className="font-medium">{r.label}</span>
                <span className="text-text-2">
                  {" · "}
                  <span className="font-mono tabular-nums">{r.found}/{r.planned}</span> in cart, plan{" "}
                  <span className="font-mono tabular-nums">{d(r.planSubtotalCents)}</span>
                  {r.cartSubtotalCents != null && (
                    <>
                      , cart <span className="font-mono tabular-nums">{d(r.cartSubtotalCents)}</span>
                    </>
                  )}
                </span>
                {r.missing.length > 0 && <p className="text-warn">missing: {r.missing.join(", ")}</p>}
              </div>
            </div>
          ))}
          {finished.cartLinks.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {finished.cartLinks.map((c) => (
                <a key={c.url} href={c.url} target="_blank" rel="noreferrer" className="btn btn-sm btn-secondary">
                  Review the {c.label} cart
                  <ExternalLink className="size-3.5 shrink-0" />
                </a>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
