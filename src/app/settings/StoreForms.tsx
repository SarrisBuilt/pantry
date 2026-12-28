"use client";
import { useActionState, useRef, useState } from "react";
import { ChevronRight, Plus, Trash2 } from "lucide-react";
import { addStoreAction, deleteStoreAction, setStoreEnabledAction, updateStoreAction, type StoreActionResult } from "./actions";
import { submitKeeping } from "../submitKeeping";
import { okText, summaryReset } from "../ui";

export type StoreRow = {
  id: number;
  slug: string;
  label: string;
  enabled: boolean;
  deliveryFeeCents: number;
  serviceFeePct: number;
  serviceFeeMinCents: number;
  freeOverCents: number | null;
  minOrderCents: number;
  uses: number;
};

// Shortcuts that fill in the form, nothing more. Whether a store delivers to an
// address, and its fees, are for the person to check on Instacart.
const COMMON_STORES: [label: string, slug: string][] = [
  ["Aldi", "aldi"],
  ["Costco", "costco"],
  ["Kroger", "kroger"],
  ["Target", "target-corp"],
  ["Publix", "publix"],
  ["Sprouts", "sprouts"],
  ["Safeway", "safeway"],
  ["Wegmans", "wegmans"],
  ["H-E-B", "heb"],
];

const money = (cents: number) => (cents / 100).toFixed(2);

/** "$10", "$3.99" */
const short = (cents: number) => `$${cents % 100 === 0 ? cents / 100 : money(cents)}`;
const percent = (fraction: number) => +(fraction * 100).toFixed(4);

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="field">
      {label}
      {children}
    </label>
  );
}

function StoreFields({ store, slugLocked = false }: { store?: StoreRow; slugLocked?: boolean }) {
  const amount = { type: "number", min: 0, step: "0.01", inputMode: "decimal", className: "field-input font-mono" } as const;
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
      <Field label="Store name">
        <input name="label" required maxLength={60} defaultValue={store?.label} placeholder="Aldi" className="field-input" />
      </Field>
      <Field label={slugLocked ? "Instacart slug (in use, fixed)" : "Instacart slug"}>
        <input
          name="slug"
          required
          maxLength={64}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          readOnly={slugLocked}
          title={slugLocked ? "Saved products or past carts use this slug, so it cannot change." : undefined}
          defaultValue={store?.slug}
          placeholder="aldi"
          className="field-input font-mono"
        />
      </Field>
      <Field label="Delivery fee ($)"><input name="deliveryFee" required {...amount} defaultValue={money(store?.deliveryFeeCents ?? 399)} /></Field>
      <Field label="Service fee (%)">
        <input name="serviceFeePct" required {...amount} max={100} defaultValue={percent(store?.serviceFeePct ?? 0.05)} />
      </Field>
      <Field label="Service fee minimum ($)"><input name="serviceFeeMin" required {...amount} defaultValue={money(store?.serviceFeeMinCents ?? 0)} /></Field>
      <Field label="Free delivery over ($)">
        <input name="freeOver" {...amount} defaultValue={store?.freeOverCents != null ? money(store.freeOverCents) : ""} placeholder="never" />
      </Field>
      <Field label="Minimum order ($)"><input name="minOrder" required {...amount} defaultValue={money(store?.minOrderCents ?? 1000)} /></Field>
    </div>
  );
}

function Result({ state }: { state: StoreActionResult | null }) {
  return state && <p role="status" className={`text-[0.8rem] ${okText(state.ok)}`}>{state.message}</p>;
}

export function AddStoreForm() {
  const formRef = useRef<HTMLFormElement>(null);
  const [state, action, pending] = useActionState<StoreActionResult | null, FormData>(addStoreAction, null);
  const fill = (label: string, slug: string) => {
    const form = formRef.current;
    if (!form) return;
    (form.elements.namedItem("label") as HTMLInputElement).value = label;
    (form.elements.namedItem("slug") as HTMLInputElement).value = slug;
  };
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-[0.8rem] text-text-3">Fill in:</span>
        {COMMON_STORES.map(([label, slug]) => (
          <button key={slug} type="button" onClick={() => fill(label, slug)} className="btn btn-sm btn-secondary rounded-full font-medium">{label}</button>
        ))}
      </div>
      <form ref={formRef} onSubmit={submitKeeping(action)} className="grid gap-4">
        <StoreFields key={state?.ok ? state.message : "new"} />
        <button disabled={pending} className="btn btn-primary justify-self-start">
          <Plus className="size-4" />
          {pending ? "Adding…" : "Add store"}
        </button>
      </form>
      <Result state={state} />
    </div>
  );
}

export function StoreCard({ store }: { store: StoreRow }) {
  const [saved, save, saving] = useActionState<StoreActionResult | null, FormData>(updateStoreAction, null);
  const [toggled, toggle, toggling] = useActionState<StoreActionResult | null, FormData>(setStoreEnabledAction, null);
  const [deleted, remove, deleting] = useActionState<StoreActionResult | null, FormData>(deleteStoreAction, null);
  const [confirming, setConfirming] = useState(false);
  return (
    <details className="group/store surface-card">
      <summary className={`${summaryReset} flex min-h-14 items-center gap-2.5 rounded-2xl px-3.5 py-2.5 transition-colors hover:bg-bg-2 sm:px-4`}>
        <ChevronRight className="size-4 shrink-0 text-text-3 transition-transform group-open/store:rotate-90" />
        <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${store.enabled ? "bg-ok" : "border border-text-3"}`} />
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className={`text-[0.95rem] font-medium wrap-anywhere ${store.enabled ? "" : "text-text-2"}`}>{store.label}</span>
          <span className="badge font-mono font-normal wrap-anywhere">{store.slug}</span>
          {!store.enabled && <span className="badge text-text-3">disabled</span>}
          <span className="basis-full text-xs tabular-nums text-text-3 sm:ml-auto sm:basis-auto">
            {short(store.deliveryFeeCents)} del · {percent(store.serviceFeePct)}% svc · {short(store.minOrderCents)} min
          </span>
        </span>
      </summary>
      <div className="grid gap-4 border-t border-line p-4 sm:p-5">
        <form onSubmit={submitKeeping(save)} className="grid gap-4">
          <input type="hidden" name="storeId" value={store.id} />
          <StoreFields store={store} slugLocked={store.uses > 0} />
          <button disabled={saving} className="btn btn-secondary justify-self-start">{saving ? "Saving…" : "Save"}</button>
        </form>
        <Result state={saved} />
        <div className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
          <form action={toggle}>
            <input type="hidden" name="storeId" value={store.id} />
            <button name="enabled" value={store.enabled ? "0" : "1"} disabled={toggling} className="btn btn-sm btn-secondary">
              {store.enabled ? "Disable" : "Enable"}
            </button>
          </form>
          {store.uses === 0 ? (
            confirming ? (
              <form action={remove}>
                <input type="hidden" name="storeId" value={store.id} />
                <button disabled={deleting} className="btn btn-sm btn-danger bg-bad-lo">
                  <Trash2 className="size-3.5" />
                  Yes, delete {store.label}
                </button>
              </form>
            ) : (
              <button type="button" onClick={() => setConfirming(true)} className="btn btn-sm btn-danger">Delete</button>
            )
          ) : (
            <span className="min-w-0 flex-1 text-xs text-text-3">In use by saved products or past carts: disable it rather than delete it.</span>
          )}
        </div>
        <Result state={toggled} />
        <Result state={deleted} />
      </div>
    </details>
  );
}
