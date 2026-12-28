"use client";
import { useActionState } from "react";
import {
  planCartRunAction,
  stageCartRunAction,
  discardRunAction,
  type SmartRunResult,
} from "./actions";
import { useBotProgress, BotProgressBar } from "./BotProgress";
import type { Plan } from "@/lib/optimizer";
import type { VerifyStoreReport } from "@/lib/cart-run";
import { dollars as d } from "./ui";

export type SmartRunData = {
  runId: number;
  status: string;
  error: string | null;
  plan: Plan;
  verify: VerifyStoreReport[] | null;
  cartLinks: { label: string; url: string }[];
};

const FINISHED: Record<string, { title: string; border: string }> = {
  CONFIRMED: { title: "carts match the plan ✓", border: "#14532d" },
  FAILED: { title: "needs attention ⚠", border: "#7c2d12" },
  CANCELLED: { title: "cancelled", border: "#7c2d12" },
};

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

  return (
    <div style={{ display: "grid", gap: ".6rem" }}>
      <form action={planAction}>
        <button
          disabled={pending}
          style={{
            background: pending ? "#3f3f46" : "#92E393",
            border: "none",
            borderRadius: 8,
            padding: ".55rem .9rem",
            color: pending ? "#fff" : "#0A0A0D",
            fontWeight: 600,
            cursor: pending ? "wait" : "pointer",
            width: "100%",
          }}
        >
          {planPending ? "Checking prices…" : "1 · Check prices and plan the carts"}
        </button>
      </form>
      {pending && progress && <BotProgressBar progress={progress} />}
      {planState && !planPending && (!planned || !planState.ok) && (
        <p style={{ fontSize: ".82rem", color: planState.ok ? "#92E393" : "#f87171", margin: 0 }}>{planState.message}</p>
      )}

      {planned && (
        <div style={{ border: "1px solid #333", borderRadius: 10, padding: ".8rem" }}>
          <div style={{ fontWeight: 600, marginBottom: ".5rem" }}>
            Plan #{planned.runId}: about {d(planned.plan.totalCents)}
            <span style={{ color: "#7A7A7D", fontWeight: 400 }}>
              {" "}({d(planned.plan.itemsCents)} items + {d(planned.plan.feesCents)} fees)
            </span>
          </div>
          <p style={{ fontSize: ".78rem", color: "#AAAAAD", marginBottom: ".6rem" }}>
            An estimate from the last prices read and the fees in your settings. Review it before filling the carts.
            Tax, tips and price changes are not included.
          </p>
          {planned.plan.error && <p style={{ fontSize: ".82rem", color: "#f87171" }}>{planned.plan.error}</p>}
          {planned.plan.stores.map((s) => (
            <div key={s.storeId} style={{ marginBottom: ".6rem" }}>
              <div style={{ fontSize: ".85rem", fontWeight: 600, color: "#92E393" }}>
                {s.label}: {d(s.totalCents)}
                <span style={{ color: "#7A7A7D", fontWeight: 400 }}>
                  {" "}(items {d(s.subtotalCents)} + delivery {d(s.deliveryFeeCents)} + service {d(s.serviceFeeCents)})
                </span>
                {s.belowMinimum && <span style={{ color: "#fb923c" }}> below the store minimum</span>}
              </div>
              <ul style={{ fontSize: ".8rem", color: "#AAAAAD", paddingLeft: "1rem" }}>
                {s.lines.map((l) => (
                  <li key={l.itemId}>
                    {l.name} ×{l.qty} at {d(l.unitPriceCents)} = {d(l.lineCents)}
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {planned.plan.unassigned.length > 0 && (
            <p style={{ fontSize: ".8rem", color: "#fb923c" }}>
              Not in the plan: {planned.plan.unassigned.map((u) => `${u.name} (${u.reason})`).join("; ")}
            </p>
          )}
          {planned.plan.relaxedMinimums && (
            <p style={{ fontSize: ".8rem", color: "#fb923c" }}>
              A store is under its order minimum. Add items, or review the split yourself: the planner does not try every possible assignment.
            </p>
          )}
          <div style={{ display: "flex", gap: ".5rem", marginTop: ".5rem" }}>
            <form action={stageAction} style={{ flex: 1 }} hidden={planned.plan.stores.length === 0}>
              <input type="hidden" name="runId" value={planned.runId} />
              <button
                disabled={pending}
                style={{
                  background: pending ? "#3f3f46" : "#1d4ed8",
                  border: "none",
                  borderRadius: 8,
                  padding: ".55rem .9rem",
                  color: "#fff",
                  fontWeight: 600,
                  cursor: pending ? "wait" : "pointer",
                  width: "100%",
                }}
              >
                {stagePending ? "Filling carts…" : "2 · Fill these carts"}
              </button>
            </form>
            <form action={discardRunAction}>
              <input type="hidden" name="runId" value={planned.runId} />
              <button
                disabled={pending}
                style={{ background: "transparent", border: "1px solid #7f1d1d", borderRadius: 8, padding: ".55rem .9rem", color: "#f87171", cursor: "pointer" }}
              >
                Discard
              </button>
            </form>
          </div>
        </div>
      )}
      {stageState && <p style={{ fontSize: ".82rem", color: stageState.ok ? "#92E393" : "#f87171", margin: 0 }}>{stageState.message}</p>}

      {finished && (
        <div style={{ border: `1px solid ${FINISHED[finished.status].border}`, borderRadius: 10, padding: ".8rem" }}>
          <div style={{ fontWeight: 600, marginBottom: ".4rem" }}>
            Run #{finished.runId}: {FINISHED[finished.status].title}
          </div>
          {finished.error && <p style={{ fontSize: ".82rem", color: "#fb923c" }}>{finished.error}</p>}
          {(finished.verify ?? []).map((r) => (
            <div key={r.storeId} style={{ fontSize: ".82rem", marginBottom: ".35rem" }}>
              <span style={{ color: r.ok ? "#92E393" : "#fb923c" }}>{r.ok ? "✓" : "⚠"} {r.label}</span>
              <span style={{ color: "#AAAAAD" }}>
                {" "}{r.found}/{r.planned} in cart, plan {d(r.planSubtotalCents)}
                {r.cartSubtotalCents != null && `, cart ${d(r.cartSubtotalCents)}`}
              </span>
              {r.missing.length > 0 && (
                <span style={{ color: "#fb923c" }}> missing: {r.missing.join(", ")}</span>
              )}
            </div>
          ))}
          {finished.cartLinks.map((c) => (
            <a key={c.url} href={c.url} target="_blank" rel="noreferrer" style={{ display: "block", marginTop: ".4rem", color: "#60a5fa", fontSize: ".85rem" }}>
              Review the {c.label} cart →
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
