import { Prisma } from "@prisma/client";
import Link from "next/link";
import { AlertTriangle, CheckCircle2, ChevronRight, Clock, ExternalLink, Minus, Plus, Sparkles, Star, Store, Trash2 } from "lucide-react";
import { requireSession } from "@/lib/auth";
import { withHouseholdScope } from "@/lib/tenant";
import { daysUntilDue, isDue } from "@/lib/cadence";
import {
  toggleLowStockAction,
  acceptSuggestionAction,
  dismissSuggestionAction,
  updateItemAction,
  markDueNeededAction,
  deleteItemAction,
  adjustQtyAction,
} from "./actions";
import { StageButton } from "./StageButton";
import { ScoutButton } from "./ScoutButton";
import { AddItemForm, FindAtStoresButton } from "./StoreFinder";
import { lastFindResult, type Suggestions } from "@/lib/find-matches";
import { SmartRunCard, type SmartRunData } from "./SmartRunCard";
import type { Plan } from "@/lib/optimizer";
import type { VerifyStoreReport } from "@/lib/cart-run";
import { parseInstacartProductUrl } from "@/lib/instacart-url";
import { assignStores } from "@/lib/store-choice";
import { CATEGORY_ORDER, groupByCategory } from "@/lib/categories";
import { StoreLinkForm } from "./StoreLinkForm";
import { Callout, Kpi, PageHeader } from "./parts";
import { dollars, summaryReset } from "./ui";

export const dynamic = "force-dynamic";

// "2h ago" style freshness for a saved price.
function ago(d: Date | null): string {
  if (!d) return "";
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (mins < 60) return `${mins}m ago`;
  if (mins < 48 * 60) return `${Math.round(mins / 60)}h ago`;
  return `${Math.round(mins / 1440)}d ago`;
}

export default async function Dashboard() {
  const { householdId } = await requireSession();

  const data = await withHouseholdScope(householdId, async (tx) => {
    const household = await tx.household.findUnique({ where: { id: householdId } });
    const stores = await tx.store.findMany({ where: { enabled: true }, orderBy: { id: "asc" } });
    const items = await tx.item.findMany({
      include: { mappings: { include: { store: true } } },
      orderBy: { name: "asc" },
    });
    // The newest run that touched a cart; a plan awaiting review has not.
    const lastRun = await tx.listRun.findFirst({
      where: { status: { in: ["BUILT", "CONFIRMED", "FAILED", "CANCELLED"] }, items: { some: {} } },
      orderBy: { createdAt: "desc" },
      include: {
        items: { include: { item: true, store: true }, orderBy: { id: "asc" } },
      },
    });
    // The newest planned run drives the smart cart card.
    const smartRun = await tx.listRun.findFirst({
      where: { planJson: { not: Prisma.DbNull } },
      orderBy: { createdAt: "desc" },
      include: { cartLinks: { include: { store: true } } },
    });
    return { household, stores, items, lastRun, smartRun };
  });

  const now = new Date();
  const dueItems = data.items.filter((it) => !it.lowStock && isDue(it, now));

  // Persisted outcome of the most recent run, so anything skipped (out
  // of stock, no match, cancelled) shows here without checking Instacart.
  const runItems = data.lastRun?.items ?? [];
  const runSkips = runItems.filter((ri) => !ri.added);
  const skipNoteByItem = new Map(runSkips.map((ri) => [ri.itemId, ri.note ?? "skipped"]));

  const smartRunData: SmartRunData | null = data.smartRun
    ? {
        runId: data.smartRun.id,
        status: data.smartRun.status,
        error: data.smartRun.error,
        plan: data.smartRun.planJson as unknown as Plan,
        verify: (data.smartRun.verifyJson as unknown as VerifyStoreReport[] | null) ?? null,
        cartLinks: data.smartRun.cartLinks.map((c) => ({ label: c.store.label, url: c.url })),
      }
    : null;

  const { grouped, orderedCats } = groupByCategory(data.items);
  const categoryOptions = [...new Set([...CATEGORY_ORDER.filter((c) => c !== "Other"), ...grouped.keys()])];

  // How many needed items each store would get from a one-store cart fill.
  const assigned = assignStores(data.items.filter((it) => it.lowStock), data.stores.map((s) => s.id));
  const storeNeeds = data.stores.map((s) => ({ ...s, needCount: [...assigned.values()].filter((id) => id === s.id).length }));

  const needCount = data.items.filter((it) => it.lowStock).length;

  return (
    <main className="grid gap-5 sm:gap-6">
      <PageHeader title={data.household?.name ?? "Pantry"}>
        {data.stores.length} {data.stores.length === 1 ? "store" : "stores"} enabled · {needCount} {needCount === 1 ? "item" : "items"} needed
      </PageHeader>

      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Kpi label="Need" value={needCount} tone={needCount > 0 ? "text-bad" : "text-ok"} />
        <Kpi label="Total items" value={data.items.length} />
        <Kpi label="Due for restock" value={dueItems.length} tone={dueItems.length > 0 ? "text-warn" : undefined} />
        <Kpi label="Stores enabled" value={data.stores.length} />
      </dl>

      {data.stores.length === 0 && (
        <Callout tone="brand" icon={Store} title="Start by adding your stores">
          <p className="mb-4">Pantry shops the Instacart stores you choose. Add one or more, then come back here to add groceries.</p>
          <Link href="/settings" className="btn btn-primary">Add Instacart stores</Link>
        </Callout>
      )}

      {/* Last cart fill: every item's outcome */}
      {data.lastRun && runItems.length > 0 && (
        <Callout
          tone={runSkips.length > 0 ? "warn" : "brand"}
          icon={runSkips.length > 0 ? AlertTriangle : CheckCircle2}
          title={
            <>
              Last {data.lastRun.status === "CANCELLED" ? "cart fill (cancelled)" : "cart fill"}:{" "}
              {[...new Set(runItems.map((ri) => ri.store.label))].join(", ")}{" "}
              <span className="whitespace-nowrap text-[0.8rem] font-normal tracking-normal text-text-3">
                {new Date(data.lastRun.createdAt).toLocaleString("en-US", {
                  month: "short",
                  day: "numeric",
                  hour: "numeric",
                  minute: "2-digit",
                })}
              </span>
            </>
          }
        >
          {runSkips.length > 0 && <p className="mb-2 font-medium text-warn">{runSkips.length} item(s) were not added.</p>}
          <ul className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
            {runItems.map((ri) => (
              <li key={ri.id} className="flex gap-2 text-[0.84rem]">
                {ri.added ? (
                  <CheckCircle2 role="img" aria-label="added" aria-hidden={false} className="mt-0.5 size-3.5 shrink-0 text-ok" />
                ) : (
                  <AlertTriangle role="img" aria-label="not added" aria-hidden={false} className="mt-0.5 size-3.5 shrink-0 text-warn" />
                )}
                <span className="min-w-0 text-text-1 wrap-anywhere">
                  {ri.item.name} <span className="font-mono tabular-nums text-text-3">×{ri.qty}</span>
                  {ri.note && <span className={ri.added ? "text-text-3" : "text-warn"}> · {ri.note}</span>}
                </span>
              </li>
            ))}
          </ul>
        </Callout>
      )}

      {/* Restock reminders */}
      {dueItems.length > 0 && (
        <Callout tone="warn" icon={Clock} title={`Due for restock (${dueItems.length})`}>
          <ul className="mb-4 flex flex-wrap gap-1.5">
            {dueItems.map((it) => (
              <li key={it.id} className="badge max-w-full">
                <span className="min-w-0 text-text-1 wrap-anywhere">{it.name}</span>
                <span className="shrink-0 text-text-3">every {it.cadenceDays}d</span>
              </li>
            ))}
          </ul>
          <form action={markDueNeededAction}>
            <button className="btn btn-secondary">Mark all due as need</button>
          </form>
        </Callout>
      )}

      {data.stores.length > 0 && (
        <section className="surface-card p-4 sm:p-5">
          <h2 className={`${sectionTitle} mb-3`}>Add item</h2>
          <AddItemForm stores={data.stores.map((s) => ({ id: s.id, label: s.label }))} categoryOptions={categoryOptions} />
        </section>
      )}

      {/* Item list */}
      <section className="grid min-w-0 gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className={sectionTitle}>
            Items <span className="font-mono text-sm font-normal tabular-nums text-text-3">({data.items.length})</span>
          </h2>
          {data.items.length > 0 && <ScoutButton />}
        </div>
        {orderedCats.map((cat) => {
          const group = grouped.get(cat)!;
          const needN = group.filter((i) => i.lowStock).length;
          return (
            <details key={cat} className="group/aisle surface-card @container">
              <summary className={`${summaryReset} flex min-h-12 items-center gap-2.5 rounded-2xl px-3.5 py-2 transition-colors hover:bg-bg-2 sm:px-4`}>
                <ChevronRight className="size-4 shrink-0 text-text-3 transition-transform group-open/aisle:rotate-90" />
                <span className="min-w-0 text-[0.95rem] font-medium wrap-anywhere">{cat}</span>
                <span className="badge font-mono tabular-nums">{group.length}</span>
                {needN > 0 && <span className="badge ml-auto shrink-0 border-bad-line bg-bad-lo text-bad">{needN} need</span>}
              </summary>
              <ul className="px-3.5 pb-1.5 sm:px-4">
                {group.map((it) => {
                  const pinnedMaps = it.mappings.filter((m) => m.externalRef && m.store.enabled);
                  const dleft = daysUntilDue(it, now);
                  // Cheapest known in-stock price across stores (as last read).
                  const priced = pinnedMaps.filter((m) => m.priceCents != null && m.inStock !== false);
                  const cheapest = priced.length > 0 ? priced.reduce((a, b) => (a.priceCents! <= b.priceCents! ? a : b)) : null;
                  const suggestions = Object.entries((it.matchSuggestions as Suggestions | null) ?? {}).filter(([sid]) => data.stores.some((s) => s.id === Number(sid)));
                  return (
                    <li key={it.id} className="border-t border-line py-3">
                      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2.5 @2xl:flex">
                        <form action={toggleLowStockAction}>
                          <input type="hidden" name="itemId" value={it.id} />
                          <button
                            title={it.lowStock ? "mark as stocked" : "mark as need"}
                            className={`inline-flex min-h-[34px] w-[5.75rem] items-center justify-center gap-1.5 rounded-lg border text-xs font-semibold transition-colors ${
                              it.lowStock ? "border-bad-line bg-bad-lo text-bad hover:border-bad" : "border-line bg-bg-2 text-text-2 hover:bg-bg-3"
                            }`}
                          >
                            <span aria-hidden="true" className={`size-1.5 rounded-full ${it.lowStock ? "bg-bad" : "border border-text-3"}`} />
                            {it.lowStock ? "need" : "stocked"}
                          </button>
                        </form>
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="min-w-0 text-[0.92rem] font-medium wrap-anywhere">{it.name}</span>
                          {cheapest && (
                            <span className="rounded-full border border-brand-line bg-brand-lo px-2 py-0.5 font-mono text-xs tabular-nums text-brand">
                              {dollars(cheapest.priceCents!)} @ {cheapest.store.label}
                            </span>
                          )}
                          {it.lowStock && skipNoteByItem.has(it.id) && (
                            <span className="badge rounded-lg border-warn-line bg-warn-lo text-warn">
                              <AlertTriangle className="size-3 shrink-0" />
                              {skipNoteByItem.get(it.id)}
                            </span>
                          )}
                        </div>
                        <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
                          <form action={adjustQtyAction} className="stepper">
                            <input type="hidden" name="itemId" value={it.id} />
                            <button name="delta" value="-1" disabled={it.defaultQty <= 1} title="one fewer" aria-label={`order one fewer ${it.name}`}>
                              <Minus className="size-3.5" />
                            </button>
                            <span>×{it.defaultQty}</span>
                            <button name="delta" value="1" disabled={it.defaultQty >= 99} title="one more" aria-label={`order one more ${it.name}`}>
                              <Plus className="size-3.5" />
                            </button>
                          </form>
                          <span className={`text-xs @2xl:w-[4.5rem] ${dleft != null && dleft <= 0 ? "font-semibold text-warn" : "text-text-3"}`}>
                            {cadenceLabel(it.cadenceDays, dleft)}
                          </span>
                          <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-text-2 @2xl:w-44">
                            {pinnedMaps.map((m) => (
                              <span key={m.id} className="inline-flex items-center gap-1">
                                {m.storeId === it.favoriteStoreId && <FavoriteStar />}
                                {m.matchKind === "SIMILAR" && <span title="close match">≈</span>}
                                {m.store.label}
                              </span>
                            ))}
                            {pinnedMaps.length === 0 && <span className="text-text-3">{it.mappings[0]?.store.label ?? "no store"}</span>}
                            {it.favoriteStoreId != null && !pinnedMaps.some((m) => m.storeId === it.favoriteStoreId) && (
                              <span className="inline-flex items-center gap-1">
                                <FavoriteStar />
                                {data.stores.find((s) => s.id === it.favoriteStoreId)?.label ?? "favorite is off"}
                              </span>
                            )}
                          </span>
                        </div>
                      </div>

                      <details className="group/edit mt-1.5">
                        <summary className={`${summaryReset} inline-flex min-h-8 items-center gap-1 rounded-md pr-2 text-xs font-medium text-text-3 transition-colors hover:text-text-1`}>
                          <ChevronRight className="size-3.5 transition-transform group-open/edit:rotate-90" />
                          Edit &amp; store links
                          {suggestions.length > 0 && <span className="badge ml-1 border-warn-line bg-warn-lo text-warn">{suggestions.length} to review</span>}
                        </summary>
                        <div className="surface-raised mt-1.5 grid gap-4 p-3 sm:p-4">
                          <form action={updateItemAction} className="grid grid-cols-2 items-end gap-3 @xl:grid-cols-6">
                            <input type="hidden" name="itemId" value={it.id} />
                            <label className="field col-span-2 @xl:col-span-4">
                              Name
                              <input name="name" defaultValue={it.name} required title="item name" className="field-input" />
                            </label>
                            <label className="field">
                              Quantity
                              <input name="defaultQty" type="number" min={1} max={99} defaultValue={it.defaultQty} title="quantity" className="field-input font-mono" />
                            </label>
                            <label className="field">
                              Every N days
                              <input
                                name="cadenceDays"
                                type="number"
                                min={1}
                                max={365}
                                defaultValue={it.cadenceDays ?? ""}
                                placeholder="none"
                                title="restock cadence (blank = on-demand)"
                                className="field-input font-mono"
                              />
                            </label>
                            <label className="field @xl:col-span-2">
                              Section
                              <input
                                name="category"
                                list="category-options"
                                autoComplete="off"
                                defaultValue={it.category ?? ""}
                                placeholder="Other"
                                title="grocery section for grouping (blank = Other)"
                                className="field-input"
                              />
                            </label>
                            <label className="field @xl:col-span-3">
                              Favorite store
                              <select
                                name="favoriteStoreId"
                                defaultValue={it.favoriteStoreId ?? ""}
                                title="favorite store: one-store cart fills always buy the item here"
                                className="field-input"
                              >
                                <option value="">no favorite</option>
                                {data.stores.map((s) => (
                                  <option key={s.id} value={s.id}>★ {s.label}</option>
                                ))}
                              </select>
                            </label>
                            <button className="btn btn-secondary col-span-2 @xl:col-span-1">Save</button>
                          </form>

                          {/* One link per store; the planner compares every linked store. */}
                          <div className="grid gap-3 border-t border-line pt-4">
                            {data.stores.map((s) => {
                              const m = it.mappings.find((mm) => mm.storeId === s.id);
                              return (
                                <StoreLinkForm key={s.id} itemId={it.id} store={{ id: s.id, label: s.label }} externalRef={m?.externalRef ?? ""}>
                                  {m?.externalRef && m.priceCents != null && (
                                    <span className="inline-flex items-center gap-1.5 text-xs">
                                      <span className={`badge ${m.inStock === false ? "border-bad-line bg-bad-lo text-bad" : "border-brand-line bg-brand-lo font-mono tabular-nums text-brand"}`}>
                                        {m.inStock === false ? "out of stock" : dollars(m.priceCents)}
                                      </span>
                                      <span className="text-text-3">{ago(m.checkedAt)}</span>
                                    </span>
                                  )}
                                  {m?.externalRef && m.matchKind && (
                                    <span className="basis-full text-xs text-text-2 wrap-anywhere">
                                      {m.matchKind === "EXACT" ? "found: same product" : `found: close match, ${m.matchName ?? ""}`}
                                    </span>
                                  )}
                                </StoreLinkForm>
                              );
                            })}
                            {suggestions.map(([sid, sug]) => (
                              <div key={sid} className="grid gap-2 rounded-lg border border-warn-line bg-warn-lo p-3 text-[0.8rem]">
                                <p className="wrap-anywhere">
                                  <span className="font-semibold text-warn">{data.stores.find((s) => s.id === Number(sid))?.label} suggestion:</span> {sug.name}
                                  {sug.priceCents != null && <span className="font-mono tabular-nums"> {dollars(sug.priceCents)}</span>}{" "}
                                  <span className="text-text-2">({sug.reason})</span>
                                </p>
                                <div className="flex flex-wrap items-center gap-2">
                                  <form action={acceptSuggestionAction}>
                                    <input type="hidden" name="itemId" value={it.id} />
                                    <input type="hidden" name="storeId" value={sid} />
                                    <button className="btn btn-sm btn-secondary">Use this</button>
                                  </form>
                                  <form action={dismissSuggestionAction}>
                                    <input type="hidden" name="itemId" value={it.id} />
                                    <input type="hidden" name="storeId" value={sid} />
                                    <button className="btn btn-sm btn-ghost">No</button>
                                  </form>
                                  <a href={sug.url} target="_blank" rel="noreferrer" className="btn btn-sm btn-ghost">
                                    View
                                    <ExternalLink className="size-3.5" />
                                  </a>
                                </div>
                              </div>
                            ))}
                          </div>
                          {pinnedMaps.some((m) => parseInstacartProductUrl(m.externalRef).ok) && data.stores.length > 1 && (
                            <FindAtStoresButton itemId={it.id} last={lastFindResult(it.id)} />
                          )}
                          <form action={deleteItemAction} className="border-t border-line pt-4">
                            <input type="hidden" name="itemId" value={it.id} />
                            <button className="btn btn-sm btn-danger">
                              <Trash2 className="size-3.5" />
                              Delete item
                            </button>
                          </form>
                        </div>
                      </details>
                    </li>
                  );
                })}
              </ul>
            </details>
          );
        })}
        {data.items.length === 0 && <p className="surface-card p-5 text-sm text-text-3">No items yet.</p>}
      </section>

      {data.stores.length > 0 && (
        <>
          <section className="surface-card border-brand-line border-t-2 border-t-brand p-4 shadow-(--shadow-md) sm:p-5">
            <h2 className={`${sectionTitle} flex items-center gap-2`}>
              <Sparkles className="size-4 shrink-0 text-brand" />
              Smart cart (lowest estimated total)
            </h2>
            <p className="mb-4 mt-1.5 text-sm text-text-2">
              Checks the price of every <b className="font-semibold text-text-1">need</b> item at every linked store and splits the list for a low total,
              fees included. You review the plan, then it fills the carts. You check out on Instacart.
            </p>
            <SmartRunCard current={smartRunData} />
          </section>

          <section className="surface-card p-4 sm:p-5">
            <h2 className={sectionTitle}>One-click Instacart</h2>
            <p className="mb-4 mt-1.5 text-sm text-text-2">
              Adds every <b className="font-semibold text-text-1">need</b> item for one store to your real Instacart cart, then you review it and check out
              there. It takes a minute or so, and it never places an order.
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              {storeNeeds.map((s) =>
                s.needCount > 0 ? (
                  <StageButton key={s.id} storeId={s.id} label={s.label} count={s.needCount} />
                ) : (
                  <div key={s.id} className="flex items-center justify-between gap-3 rounded-xl border border-dashed border-line px-3.5 py-3 text-[0.8rem] text-text-3">
                    <span className="min-w-0 wrap-anywhere">{s.label}</span>
                    <span className="shrink-0">no items marked need</span>
                  </div>
                ),
              )}
            </div>
          </section>
        </>
      )}
    </main>
  );
}

function cadenceLabel(cadenceDays: number | null, dleft: number | null): string {
  if (cadenceDays == null || dleft == null) return "on-demand";
  if (dleft <= 0) return "due now";
  return `in ${dleft}d`;
}

function FavoriteStar() {
  return <Star role="img" aria-label="favorite store" aria-hidden={false} className="size-3 shrink-0 fill-current text-brand" />;
}

const sectionTitle = "text-base font-semibold tracking-tight";
