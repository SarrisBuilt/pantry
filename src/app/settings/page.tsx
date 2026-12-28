import Link from "next/link";
import { requireSession } from "@/lib/auth";
import { MAX_OPTIMIZER_STORES } from "@/lib/optimizer";
import { withHouseholdScope } from "@/lib/tenant";
import { saveCadenceAction } from "../actions";
import { StoreLinkForm } from "../StoreLinkForm";
import { card, group, h1, h2, input, muted, navLink, pageHeader, smallBtn } from "../ui";
import { AddStoreForm, StoreCard } from "./StoreForms";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const { householdId } = await requireSession();

  const { items, stores } = await withHouseholdScope(householdId, async (tx) => ({
    items: await tx.item.findMany({ include: { mappings: true }, orderBy: { name: "asc" } }),
    stores: await tx.store.findMany({
      orderBy: [{ enabled: "desc" }, { id: "asc" }],
      include: { _count: { select: { mappings: true, runItems: true, cartLinks: true } } },
    }),
  }));
  const enabled = stores.filter((s) => s.enabled);

  return (
    <main style={{ display: "grid", gap: "1.75rem" }}>
      <header style={pageHeader}>
        <h1 style={h1}>Stores &amp; settings</h1>
        <Link href="/" style={navLink}>← dashboard</Link>
      </header>

      <section style={{ display: "grid", gap: ".75rem", minWidth: 0 }}>
        <h2 style={{ ...h2, marginBottom: 0 }}>Instacart stores ({enabled.length} of {MAX_OPTIMIZER_STORES} enabled)</h2>
        <p style={muted}>
          The slug is the part after <code>/store/</code> in a store&apos;s Instacart address. Run{" "}
          <code>npm run instacart:retailers</code> to list every exact slug available at the address on your Instacart
          account. Fees are only used to estimate totals, so copy them from what Instacart shows you.
        </p>
        <div style={card}>
          <h3 style={{ ...h2, fontSize: ".88rem" }}>Add a store</h3>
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

      <section style={{ ...card, display: "grid", gap: ".1rem" }}>
        <h2 style={{ ...h2, marginBottom: ".4rem" }}>Saved products</h2>
        <p style={{ ...muted, marginBottom: ".75rem" }}>
          Link an item to the exact product at each store. Cart fills then add that product every time. Without a link,
          the item is found by name at the store it was added to.
        </p>
        {items.map((it) => {
          const linkAt = (storeId: number) => it.mappings.find((m) => m.storeId === storeId)?.externalRef ?? "";
          const linked = enabled.filter((s) => linkAt(s.id)).length;
          return (
            <details key={it.id} style={group}>
              <summary style={{ cursor: "pointer", fontSize: ".9rem", padding: ".35rem 0", overflowWrap: "anywhere" }}>
                {it.name}{" "}
                <span style={{ color: linked > 0 ? "#92E393" : "#8A8A8E", fontSize: ".78rem" }}>
                  {linked > 0 ? `linked at ${linked} of ${enabled.length}` : "found by name"}
                </span>
              </summary>
              <div style={{ display: "grid", gap: ".5rem", margin: ".3rem 0 .6rem" }}>
                {enabled.map((s) => (
                  <StoreLinkForm key={s.id} itemId={it.id} store={{ id: s.id, label: s.label }} externalRef={linkAt(s.id)} />
                ))}
                <form action={saveCadenceAction} style={{ display: "flex", gap: ".4rem", alignItems: "center", flexWrap: "wrap", ...muted }}>
                  <input type="hidden" name="itemId" value={it.id} />
                  <label>
                    Restock every{" "}
                    <input name="cadenceDays" type="number" min={1} max={365} defaultValue={it.cadenceDays ?? ""} style={{ ...input, width: 72 }} /> days
                  </label>
                  <button style={smallBtn}>Save</button>
                  <span>(blank: only when needed)</span>
                </form>
              </div>
            </details>
          );
        })}
        {items.length === 0 && <p style={muted}>No items yet. Add some on the dashboard.</p>}
      </section>
    </main>
  );
}
