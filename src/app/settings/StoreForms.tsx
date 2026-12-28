"use client";
import { useActionState, useRef, useState } from "react";
import { addStoreAction, deleteStoreAction, setStoreEnabledAction, updateStoreAction, type StoreActionResult } from "./actions";
import { submitKeeping } from "../submitKeeping";
import { btn, card, input, okColor, primaryBtn, smallBtn } from "../ui";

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

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label style={{ display: "grid", gap: ".25rem", color: "#AAAAAD", fontSize: ".78rem", minWidth: 0, alignContent: "end" }}>
      {label}
      {children}
    </label>
  );
}

function StoreFields({ store, slugLocked = false }: { store?: StoreRow; slugLocked?: boolean }) {
  const wide = { ...input, width: "100%" };
  const amount = { type: "number", min: 0, step: "0.01", inputMode: "decimal", style: wide } as const;
  return (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: ".6rem" }}>
      <Field label="Store name">
        <input name="label" required maxLength={60} defaultValue={store?.label} placeholder="Aldi" style={wide} />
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
          style={{ ...wide, ...(slugLocked ? { color: "#8A8A8E" } : {}) }}
        />
      </Field>
      <Field label="Delivery fee ($)"><input name="deliveryFee" required {...amount} defaultValue={money(store?.deliveryFeeCents ?? 399)} /></Field>
      <Field label="Service fee (%)">
        <input name="serviceFeePct" required {...amount} max={100} defaultValue={+((store?.serviceFeePct ?? 0.05) * 100).toFixed(4)} />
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
  return state && <p role="status" style={{ fontSize: ".8rem", color: okColor(state.ok), margin: 0 }}>{state.message}</p>;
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
    <div style={{ display: "grid", gap: ".7rem" }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: ".4rem", alignItems: "center" }}>
        <span style={{ color: "#8A8A8E", fontSize: ".78rem" }}>Fill in:</span>
        {COMMON_STORES.map(([label, slug]) => (
          <button key={slug} type="button" onClick={() => fill(label, slug)} style={{ ...smallBtn, borderRadius: 999 }}>{label}</button>
        ))}
      </div>
      <form
        ref={formRef}
        onSubmit={submitKeeping(action)}
        style={{ display: "grid", gap: ".7rem" }}
      >
        <StoreFields key={state?.ok ? state.message : "new"} />
        <button disabled={pending} style={{ ...primaryBtn, justifySelf: "start" }}>{pending ? "Adding…" : "Add store"}</button>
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
    <details style={{ ...card, padding: ".7rem 1rem", opacity: store.enabled ? 1 : 0.75 }}>
      <summary style={{ cursor: "pointer", fontSize: ".9rem", fontWeight: 600, overflowWrap: "anywhere" }}>
        {store.label} <span style={{ color: "#8A8A8E", fontWeight: 400 }}>· {store.slug}{store.enabled ? "" : " · disabled"}</span>
      </summary>
      <div style={{ display: "grid", gap: ".7rem", marginTop: ".7rem" }}>
        <form onSubmit={submitKeeping(save)} style={{ display: "grid", gap: ".7rem" }}>
          <input type="hidden" name="storeId" value={store.id} />
          <StoreFields store={store} slugLocked={store.uses > 0} />
          <button disabled={saving} style={{ ...btn, justifySelf: "start" }}>{saving ? "Saving…" : "Save"}</button>
        </form>
        <Result state={saved} />
        <div style={{ display: "flex", gap: ".5rem", flexWrap: "wrap", alignItems: "center" }}>
          <form action={toggle}>
            <input type="hidden" name="storeId" value={store.id} />
            <button name="enabled" value={store.enabled ? "0" : "1"} disabled={toggling} style={smallBtn}>
              {store.enabled ? "Disable" : "Enable"}
            </button>
          </form>
          {store.uses === 0 ? (
            confirming ? (
              <form action={remove}>
                <input type="hidden" name="storeId" value={store.id} />
                <button disabled={deleting} style={{ ...smallBtn, background: "#7f1d1d" }}>Yes, delete {store.label}</button>
              </form>
            ) : (
              <button type="button" onClick={() => setConfirming(true)} style={{ ...smallBtn, background: "transparent", color: "#f87171" }}>Delete</button>
            )
          ) : (
            <span style={{ color: "#8A8A8E", fontSize: ".75rem" }}>In use by saved products or past carts: disable it rather than delete it.</span>
          )}
        </div>
        <Result state={toggled} />
        <Result state={deleted} />
      </div>
    </details>
  );
}
