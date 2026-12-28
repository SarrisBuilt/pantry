"use client";
import { useActionState, useEffect, useRef } from "react";
import { Link2, Plus, Search } from "lucide-react";
import { addItemAction, findMatchesAction, type AddItemResult } from "./actions";
import { submitKeeping } from "./submitKeeping";
import { okText } from "./ui";

export function AddItemForm({ stores, categoryOptions }: { stores: { id: number; label: string }[]; categoryOptions: string[] }) {
  const [state, action, pending] = useActionState<AddItemResult | null, FormData>(addItemAction, null);
  const formRef = useRef<HTMLFormElement>(null);
  // Cleared only once the item is in; a refused form keeps what was typed.
  useEffect(() => {
    if (state?.ok) formRef.current?.reset();
  }, [state]);
  return (
    <div className="grid gap-3">
      <form ref={formRef} onSubmit={submitKeeping(action)} className="grid gap-3">
        <div className="flex gap-2">
          <div className="relative min-w-0 flex-1">
            <Link2 className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-text-3" />
            <input
              name="productUrl"
              placeholder="Paste an Instacart product link"
              aria-label="Instacart product link"
              title="Open the product inside one store on instacart.com and copy its address. It is then looked up at your other stores."
              className="field-input pl-9"
            />
          </div>
          <button disabled={pending} className="btn btn-primary shrink-0">
            <Plus className="size-4" />
            {pending ? "Adding…" : "Add"}
          </button>
        </div>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-6">
          <label className="field col-span-2 sm:col-span-4">
            Name (optional with a link)
            <input name="name" className="field-input" />
          </label>
          <label className="field">
            Quantity
            <input name="defaultQty" type="number" min={1} max={99} defaultValue={1} title="quantity" className="field-input font-mono" />
          </label>
          <label className="field">
            Every N days
            <input name="cadenceDays" type="number" min={1} max={365} placeholder="none" title="restock cadence (optional)" className="field-input font-mono" />
          </label>
          <label className="field sm:col-span-3">
            Section
            <input name="category" list="category-options" autoComplete="off" placeholder="optional" title="grocery section for grouping" className="field-input" />
          </label>
          <datalist id="category-options">
            {categoryOptions.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
          <label className="field sm:col-span-3">
            Store (without a link)
            <select name="storeId" defaultValue="" title="only needed without a link" className="field-input">
              <option value="">choose a store</option>
              {stores.map((s) => (
                <option key={s.id} value={s.id}>{s.label}</option>
              ))}
            </select>
          </label>
        </div>
      </form>
      {state && <div role="status" className={`text-[0.8rem] ${okText(state.ok)}`}>{state.message}</div>}
    </div>
  );
}

// `last` is the item's latest store-finder line from the server. The page
// refreshes itself when a run ends (GlobalBotStatus), which brings the outcome.
export function FindAtStoresButton({ itemId, last }: { itemId: number; last: string | null }) {
  const [state, action, pending] = useActionState<AddItemResult | null, FormData>(findMatchesAction, null);
  const refused = state && !state.ok ? state.message : null;
  return (
    <div className="grid gap-1.5">
      <form action={action}>
        <input type="hidden" name="itemId" value={itemId} />
        <button disabled={pending} className="btn btn-sm btn-secondary">
          <Search className="size-3.5" />
          Find at other stores
        </button>
      </form>
      {(refused || last) && (
        <div role="status" className={`text-xs ${refused ? "text-bad" : "text-text-2"}`}>{refused ?? last}</div>
      )}
    </div>
  );
}
