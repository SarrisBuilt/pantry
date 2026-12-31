import { ChevronRight } from "lucide-react";
import { aiForHousehold } from "@/lib/ai-prefs";
import { requireSession } from "@/lib/auth";
import { MAX_OPTIMIZER_STORES } from "@/lib/optimizer";
import { withHouseholdScope } from "@/lib/tenant";
import { saveCadenceAction } from "../actions";
import { StoreLinkForm } from "../StoreLinkForm";
import { EnvReloadHint, PageHeader } from "../parts";
import { summaryReset } from "../ui";
import { AiSettingsForm } from "./AiSettingsForm";
import { AddStoreForm, StoreCard } from "./StoreForms";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const { householdId } = await requireSession();

  const { household, items, stores } = await withHouseholdScope(householdId, async (tx) => ({
    household: await tx.household.findUniqueOrThrow({ where: { id: householdId } }),
    items: await tx.item.findMany({ include: { mappings: true }, orderBy: { name: "asc" } }),
    stores: await tx.store.findMany({
      orderBy: [{ enabled: "desc" }, { id: "asc" }],
      include: { _count: { select: { mappings: true, runItems: true, cartLinks: true } } },
    }),
  }));
  const enabled = stores.filter((s) => s.enabled);
  const ai = aiForHousehold(household.aiPrefs);
  const [aiBadge, aiTone] = {
    disabled: ["Off (optional)", "text-text-3"],
    invalid: ["Needs a fix", "border-warn-line bg-warn-lo text-warn"],
    unavailable: ["Pick a mode", "border-warn-line bg-warn-lo text-warn"],
    ready: ["Configured", "border-brand-line bg-brand-lo text-brand"],
  }[ai.state];

  return (
    <main className="grid gap-7">
      <PageHeader title="Stores & settings">Where Pantry shops, what each store charges, and which products it links to.</PageHeader>

      <section className="surface-card grid min-w-0 gap-2 p-4 text-[0.84rem] leading-relaxed text-text-2 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h2 className="text-base font-semibold tracking-tight text-text-1">AI provider</h2>
          <span className={`badge ${aiTone}`}>{aiBadge}</span>
        </div>
        {ai.state === "disabled" && (
          <p>
            Lists, inventory, prices, exact-product links and cart fills all work without AI. To add recipes and close
            matches at other stores, bring your own API key: set <code>ANTHROPIC_API_KEY</code>, <code>OPENAI_API_KEY</code> or{" "}
            <code>GEMINI_API_KEY</code> in <code>.env</code>, or <code>AI_BASE_URL</code> and <code>AI_MODEL</code> for a
            local server such as Ollama. Or use a subscription CLI you are signed in to on this machine: set{" "}
            <code>AI_PROVIDER</code> to <code>agy</code>, <code>claude</code> or <code>codex</code> (local Node, not Docker).
          </p>
        )}
        {ai.state === "invalid" && <p className="text-warn wrap-anywhere">{ai.error}</p>}
        {ai.state === "unavailable" && (
          <p role="alert" className="text-warn">
            {ai.error} Nothing is sent until you pick and save one here, or set the old one up in <code>.env</code> again.
          </p>
        )}
        {(ai.state === "ready" || ai.state === "unavailable") && (
          <>
            <AiSettingsForm choices={ai.choices} active={ai.state === "ready" ? ai.key : null} />
            <p>The providers and models on offer come from <code>.env</code>. The connection itself is not tested here.</p>
          </>
        )}
        <p className="text-[0.8rem] text-text-3"><EnvReloadHint /></p>
      </section>

      <section className="grid min-w-0 gap-3">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h2 className="text-base font-semibold tracking-tight">Instacart stores</h2>
          <span className="badge gap-2.5 px-3 py-1">
            <span aria-hidden="true" className="h-1.5 w-16 overflow-hidden rounded-full bg-bg-4">
              <span className="block h-full rounded-full bg-brand" style={{ width: `${Math.min(100, (enabled.length / MAX_OPTIMIZER_STORES) * 100)}%` }} />
            </span>
            <span className="tabular-nums">{enabled.length} of {MAX_OPTIMIZER_STORES} enabled</span>
          </span>
        </div>
        <p className="text-[0.84rem] leading-relaxed text-text-2">
          The slug is the part after <code>/store/</code> in a store&apos;s Instacart address. Run{" "}
          <code>npm run instacart:retailers</code> to list every exact slug available at the address on your Instacart
          account. Fees are only used to estimate totals, so copy them from what Instacart shows you.
        </p>
        <div className="surface-card p-4 sm:p-5">
          <h3 className="mb-3 text-[0.95rem] font-semibold tracking-tight">Add a store</h3>
          <AddStoreForm />
        </div>
        {stores.map(({ _count, id, slug, label, enabled, deliveryFeeCents, serviceFeePct, serviceFeeMinCents, freeOverCents, minOrderCents }) => (
          <StoreCard
            key={id}
            store={{
              id, slug, label, enabled, deliveryFeeCents, serviceFeePct, serviceFeeMinCents, freeOverCents, minOrderCents,
              uses: _count.mappings + _count.runItems + _count.cartLinks,
            }}
          />
        ))}
      </section>

      <section className="grid min-w-0 gap-3">
        <h2 className="text-base font-semibold tracking-tight">Saved products</h2>
        <p className="text-[0.84rem] leading-relaxed text-text-2">
          Link an item to the exact product at each store. Cart fills then add that product every time. Without a link,
          the item is found by name at the store it was added to.
        </p>
        {items.length > 0 && (
          <div className="surface-card divide-y divide-line">
            {items.map((it) => {
              const linkAt = (storeId: number) => it.mappings.find((m) => m.storeId === storeId)?.externalRef ?? "";
              const linked = enabled.filter((s) => linkAt(s.id)).length;
              return (
                <details key={it.id} className="group/product">
                  <summary className={`${summaryReset} flex min-h-12 items-center gap-2.5 rounded-2xl px-3.5 py-2 transition-colors hover:bg-bg-2 sm:px-4`}>
                    <ChevronRight className="size-4 shrink-0 text-text-3 transition-transform group-open/product:rotate-90" />
                    <span className="min-w-0 flex-1 text-[0.92rem] font-medium wrap-anywhere">{it.name}</span>
                    <span className={`badge shrink-0 ${linked > 0 ? "border-brand-line bg-brand-lo text-brand" : "text-text-3"}`}>
                      {linked > 0 ? `linked at ${linked} of ${enabled.length}` : "found by name"}
                    </span>
                  </summary>
                  <div className="grid gap-3 px-3.5 pb-4 pt-1 sm:px-4">
                    {enabled.map((s) => (
                      <StoreLinkForm key={s.id} itemId={it.id} store={{ id: s.id, label: s.label }} externalRef={linkAt(s.id)} />
                    ))}
                    <form action={saveCadenceAction} className="flex flex-wrap items-center gap-2 border-t border-line pt-3 text-[0.8rem] text-text-2">
                      <input type="hidden" name="itemId" value={it.id} />
                      <label className="flex items-center gap-2">
                        Restock every
                        <input
                          name="cadenceDays"
                          type="number"
                          min={1}
                          max={365}
                          defaultValue={it.cadenceDays ?? ""}
                          className="field-input min-h-[34px] w-[4.5rem] py-1 font-mono"
                        />
                        days
                      </label>
                      <button className="btn btn-sm btn-secondary">Save</button>
                      <span className="text-text-3">(blank: only when needed)</span>
                    </form>
                  </div>
                </details>
              );
            })}
          </div>
        )}
        {items.length === 0 && <p className="surface-card p-5 text-sm text-text-3">No items yet. Add some on the dashboard.</p>}
      </section>
    </main>
  );
}
