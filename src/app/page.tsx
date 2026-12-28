import { Prisma } from "@prisma/client";
import Link from "next/link";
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
import { btn, card, dollars, group as groupStyle, h1, h2, input, navLink, pageHeader, row, smallBtn, stepBtn } from "./ui";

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

  return (
    <main style={{ display: "grid", gap: "1.75rem" }}>
      <header style={pageHeader}>
        <h1 style={h1}>{data.household?.name ?? "Pantry"}</h1>
        <nav style={{ display: "flex", gap: ".5rem .9rem", flexWrap: "wrap" }}>
          <Link href="/recipes" style={navLink}>recipes</Link>
          <Link href="/inventory" style={navLink}>inventory</Link>
          <Link href="/settings" style={navLink}>stores &amp; settings</Link>
          {/* A plain link: prefetching this one would sign you out. */}
          <a href="/logout" style={navLink}>sign out</a>
        </nav>
      </header>

      {data.stores.length === 0 && (
        <section style={{ ...card, borderColor: "#92E393" }}>
          <h2 style={h2}>Start by adding your stores</h2>
          <p style={{ color: "#AAAAAD", fontSize: ".88rem", marginBottom: ".9rem" }}>
            Pantry shops the Instacart stores you choose. Add one or more, then come back here to add groceries.
          </p>
          <Link href="/settings" style={{ ...btn, display: "inline-block", background: "#92E393", color: "#0A0A0D", textDecoration: "none" }}>
            Add Instacart stores
          </Link>
        </section>
      )}

      {/* Last cart fill: every item's outcome */}
      {data.lastRun && runItems.length > 0 && (
        <section
          style={{
            ...card,
            borderColor: runSkips.length > 0 ? "#7c2d12" : "#14532d",
          }}
        >
          <h2 style={h2}>
            Last {data.lastRun.status === "CANCELLED" ? "cart fill (cancelled)" : "cart fill"}:{" "}
            {[...new Set(runItems.map((ri) => ri.store.label))].join(", ")}{" "}
            <span style={{ color: "#7A7A7D", fontWeight: 400 }}>
              {new Date(data.lastRun.createdAt).toLocaleString("en-US", {
                month: "short",
                day: "numeric",
                hour: "numeric",
                minute: "2-digit",
              })}
            </span>
          </h2>
          {runSkips.length > 0 && (
            <p style={{ color: "#fb923c", fontSize: ".85rem", marginBottom: ".5rem" }}>
              ⚠ {runSkips.length} item(s) were not added.
            </p>
          )}
          <ul style={{ display: "grid", gap: ".25rem" }}>
            {runItems.map((ri) => (
              <li key={ri.id} style={{ fontSize: ".85rem", display: "flex", gap: ".5rem" }}>
                <span style={{ color: ri.added ? "#92E393" : "#fb923c" }}>{ri.added ? "✓" : "⚠"}</span>
                <span>
                  {ri.item.name} ×{ri.qty}
                  {ri.note && (
                    <span style={{ color: ri.added ? "#7A7A7D" : "#fb923c" }}> · {ri.note}</span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Restock reminders */}
      {dueItems.length > 0 && (
        <section style={{ ...card, borderColor: "#7c5e10", background: "#1a1408" }}>
          <h2 style={h2}>Due for restock ({dueItems.length})</h2>
          <ul style={{ display: "grid", gap: ".25rem", marginBottom: ".75rem" }}>
            {dueItems.map((it) => (
              <li key={it.id} style={{ fontSize: ".88rem", color: "#fbbf24" }}>
                {it.name} <span style={{ color: "#AAAAAD" }}>· every {it.cadenceDays}d</span>
              </li>
            ))}
          </ul>
          <form action={markDueNeededAction}>
            <button style={{ ...btn, background: "#b45309" }}>Mark all due as need</button>
          </form>
        </section>
      )}

      {data.stores.length > 0 && (
      <section style={card}>
        <h2 style={h2}>Add item</h2>
        <AddItemForm stores={data.stores.map((s) => ({ id: s.id, label: s.label }))} categoryOptions={categoryOptions} />
      </section>
      )}

      {/* Item list */}
      <section style={card}>
        <h2 style={h2}>Items ({data.items.length})</h2>
        {data.items.length > 0 && (
          <div style={{ marginBottom: ".75rem" }}>
            <ScoutButton />
          </div>
        )}
        {orderedCats.map((cat) => {
          const group = grouped.get(cat)!;
          const needN = group.filter((i) => i.lowStock).length;
          return (
        <details key={cat} style={groupStyle}>
          <summary style={{ cursor: "pointer", fontSize: ".9rem", fontWeight: 600, padding: ".35rem 0", color: "#EEEEF1" }}>
            {cat} <span style={{ color: "#7A7A7D", fontWeight: 400 }}>({group.length}{needN > 0 ? `, ${needN} need` : ""})</span>
          </summary>
        <ul style={{ display: "grid", gap: ".4rem", margin: ".2rem 0 .6rem" }}>
          {group.map((it) => {
            const pinnedMaps = it.mappings.filter((m) => m.externalRef && m.store.enabled);
            const dleft = daysUntilDue(it, now);
            // Cheapest known in-stock price across stores (as last read).
            const priced = pinnedMaps.filter((m) => m.priceCents != null && m.inStock !== false);
            const cheapest = priced.length > 0 ? priced.reduce((a, b) => (a.priceCents! <= b.priceCents! ? a : b)) : null;
            return (
              <li key={it.id} style={{ ...row, alignItems: "flex-start", flexWrap: "wrap" }}>
                <form action={toggleLowStockAction}>
                  <input type="hidden" name="itemId" value={it.id} />
                  <button style={{ ...chip, background: it.lowStock ? "#7f1d1d" : "#262629" }}>
                    {it.lowStock ? "● need" : "○ stocked"}
                  </button>
                </form>
                <span style={{ flex: 1, minWidth: 140 }}>
                  {it.name}
                  {cheapest && (
                    <span style={{ color: "#92E393", fontSize: ".72rem", marginLeft: ".4rem" }}>
                      {dollars(cheapest.priceCents!)} @ {cheapest.store.label}
                    </span>
                  )}
                  {it.lowStock && skipNoteByItem.has(it.id) && (
                    <span style={{ color: "#fb923c", fontSize: ".72rem", marginLeft: ".4rem" }}>
                      ⚠ {skipNoteByItem.get(it.id)}
                    </span>
                  )}
                </span>
                <form action={adjustQtyAction} style={{ display: "flex", alignItems: "center", gap: ".3rem" }}>
                  <input type="hidden" name="itemId" value={it.id} />
                  <button name="delta" value="-1" disabled={it.defaultQty <= 1} title="one fewer" aria-label={`order one fewer ${it.name}`} style={stepBtn}>−</button>
                  <span style={{ minWidth: 26, textAlign: "center", fontSize: ".85rem", color: "#EEEEF1" }}>×{it.defaultQty}</span>
                  <button name="delta" value="1" disabled={it.defaultQty >= 99} title="one more" aria-label={`order one more ${it.name}`} style={stepBtn}>+</button>
                </form>
                <span style={{ color: cadenceColor(dleft), fontSize: ".78rem" }}>
                  {cadenceLabel(it.cadenceDays, dleft)}
                </span>
                <span style={{ color: "#7A7A7D", fontSize: ".8rem" }}>
                  {pinnedMaps.length > 0
                    ? pinnedMaps
                        .map((m) => `${m.storeId === it.favoriteStoreId ? "★ " : ""}${m.matchKind === "SIMILAR" ? "≈ " : ""}${m.store.label}`)
                        .join(" · ")
                    : (it.mappings[0]?.store.label ?? "no store")}
                  {it.favoriteStoreId != null && !pinnedMaps.some((m) => m.storeId === it.favoriteStoreId) &&
                    ` · ★ ${data.stores.find((s) => s.id === it.favoriteStoreId)?.label ?? "favorite is off"}`}
                </span>
                <details style={{ flexBasis: "100%", marginTop: ".4rem" }}>
                  <summary style={{ cursor: "pointer", color: "#7A7A7D", fontSize: ".78rem" }}>edit / store links</summary>
                  <form action={updateItemAction} style={{ display: "flex", gap: ".4rem", flexWrap: "wrap", marginTop: ".5rem" }}>
                    <input type="hidden" name="itemId" value={it.id} />
                    <input
                      name="name"
                      defaultValue={it.name}
                      required
                      title="item name"
                      style={{ ...input, width: 140 }}
                    />
                    <input
                      name="defaultQty"
                      type="number"
                      min={1}
                      max={99}
                      defaultValue={it.defaultQty}
                      title="quantity"
                      style={{ ...input, width: 64 }}
                    />
                    <input
                      name="cadenceDays"
                      type="number"
                      min={1}
                      max={365}
                      defaultValue={it.cadenceDays ?? ""}
                      placeholder="every N days"
                      title="restock cadence (blank = on-demand)"
                      style={{ ...input, width: 120 }}
                    />
                    <input
                      name="category"
                      list="category-options"
                      autoComplete="off"
                      defaultValue={it.category ?? ""}
                      placeholder="section"
                      title="grocery section for grouping (blank = Other)"
                      style={{ ...input, width: 120 }}
                    />
                    <select
                      name="favoriteStoreId"
                      defaultValue={it.favoriteStoreId ?? ""}
                      title="favorite store: one-store cart fills always buy the item here"
                      style={input}
                    >
                      <option value="">no favorite</option>
                      {data.stores.map((s) => (
                        <option key={s.id} value={s.id}>★ {s.label}</option>
                      ))}
                    </select>
                    <button style={btn}>Save</button>
                  </form>
                  {/* One link per store; the planner compares every linked store. */}
                  <div style={{ display: "grid", gap: ".35rem", marginTop: ".6rem" }}>
                    {data.stores.map((s) => {
                      const m = it.mappings.find((mm) => mm.storeId === s.id);
                      return (
                        <StoreLinkForm key={s.id} itemId={it.id} store={{ id: s.id, label: s.label }} externalRef={m?.externalRef ?? ""}>
                          {m?.externalRef && m.priceCents != null && (
                            <span style={{ fontSize: ".72rem", color: m.inStock === false ? "#f87171" : "#92E393" }}>
                              {m.inStock === false ? "out of stock" : dollars(m.priceCents)}
                              <span style={{ color: "#7A7A7D" }}> {ago(m.checkedAt)}</span>
                            </span>
                          )}
                          {m?.externalRef && m.matchKind && (
                            <span style={{ flexBasis: "100%", fontSize: ".72rem", color: "#AAAAAD" }}>
                              {m.matchKind === "EXACT" ? "found: same product" : `found: close match, ${m.matchName ?? ""}`}
                            </span>
                          )}
                        </StoreLinkForm>
                      );
                    })}
                    {Object.entries((it.matchSuggestions as Suggestions | null) ?? {}).filter(([sid]) => data.stores.some((s) => s.id === Number(sid))).map(([sid, sug]) => (
                      <div key={sid} style={{ display: "flex", gap: ".4rem", alignItems: "center", flexWrap: "wrap", fontSize: ".75rem", color: "#fbbf24" }}>
                        <span>
                          {data.stores.find((s) => s.id === Number(sid))?.label} suggestion: {sug.name}
                          {sug.priceCents != null && ` ${dollars(sug.priceCents)}`} ({sug.reason})
                        </span>
                        <a href={sug.url} target="_blank" rel="noreferrer" style={{ color: "#AAAAAD" }}>view</a>
                        <form action={acceptSuggestionAction}>
                          <input type="hidden" name="itemId" value={it.id} />
                          <input type="hidden" name="storeId" value={sid} />
                          <button style={smallBtn}>Use this</button>
                        </form>
                        <form action={dismissSuggestionAction}>
                          <input type="hidden" name="itemId" value={it.id} />
                          <input type="hidden" name="storeId" value={sid} />
                          <button style={{ ...smallBtn, background: "transparent" }}>No</button>
                        </form>
                      </div>
                    ))}
                  </div>
                  {pinnedMaps.some((m) => parseInstacartProductUrl(m.externalRef).ok) && data.stores.length > 1 && (
                    <FindAtStoresButton itemId={it.id} last={lastFindResult(it.id)} />
                  )}
                  <form action={deleteItemAction} style={{ marginTop: ".5rem" }}>
                    <input type="hidden" name="itemId" value={it.id} />
                    <button style={{ ...btn, background: "#7f1d1d" }}>Delete item</button>
                  </form>
                </details>
              </li>
            );
          })}
        </ul>
        </details>
          );
        })}
        {data.items.length === 0 && <p style={{ color: "#7A7A7D" }}>No items yet.</p>}
      </section>

      {data.stores.length > 0 && (
        <>
          <section style={{ ...card, borderColor: "#1d4ed8" }}>
            <h2 style={h2}>Smart cart (lowest estimated total)</h2>
            <p style={{ color: "#AAAAAD", fontSize: ".85rem", marginBottom: ".75rem" }}>
              Checks the price of every <b>need</b> item at every linked store and splits the list for a low total,
              fees included. You review the plan, then it fills the carts. You check out on Instacart.
            </p>
            <SmartRunCard current={smartRunData} />
          </section>

          <section style={{ ...card, borderColor: "#14532d" }}>
            <h2 style={h2}>One-click Instacart</h2>
            <p style={{ color: "#AAAAAD", fontSize: ".85rem", marginBottom: ".75rem" }}>
              Adds every <b>need</b> item for one store to your real Instacart cart, then you review it and check out
              there. It takes a minute or so, and it never places an order.
            </p>
            <div style={{ display: "grid", gap: ".75rem" }}>
              {storeNeeds.map((s) =>
                s.needCount > 0 ? (
                  <StageButton key={s.id} storeId={s.id} label={s.label} count={s.needCount} />
                ) : (
                  <div key={s.id} style={{ color: "#7A7A7D", fontSize: ".82rem" }}>
                    {s.label}: no items marked need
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

function cadenceColor(dleft: number | null): string {
  if (dleft == null) return "#7A7A7D";
  if (dleft <= 0) return "#fbbf24";
  if (dleft <= 3) return "#AAAAAD";
  return "#7A7A7D";
}

const chip: React.CSSProperties = { border: "none", borderRadius: 999, padding: ".45rem .7rem", color: "#fff", fontSize: ".75rem", cursor: "pointer" };
