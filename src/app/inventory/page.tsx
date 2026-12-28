import Link from "next/link";
import { requireSession } from "@/lib/auth";
import { withHouseholdScope } from "@/lib/tenant";
import { groupByCategory } from "@/lib/categories";
import { adjustOnHandAction, setOnHandAction } from "../actions";
import { card, group as groupStyle, h1, h2, input, navLink, pageHeader, row, smallBtn, stepBtn } from "../ui";

export const dynamic = "force-dynamic";

// Units actually in the house, per item. Reaching 0 marks the item "need", so
// it flows into the next cart; going back above 0 clears it. Filling a cart adds
// what was bought; the steppers cover everything else.
export default async function Inventory() {
  const { householdId } = await requireSession();

  const items = await withHouseholdScope(householdId, (tx) =>
    tx.item.findMany({ orderBy: { name: "asc" } }),
  );

  const { grouped, orderedCats } = groupByCategory(items);
  const zeroTotal = items.filter((i) => i.onHand === 0).length;

  return (
    <main style={{ display: "grid", gap: "1.75rem" }}>
      <header style={pageHeader}>
        <h1 style={h1}>Inventory</h1>
        <Link href="/" style={navLink}>← dashboard</Link>
      </header>

      <section style={card}>
        <h2 style={h2}>
          On hand ({items.length} items{zeroTotal > 0 ? `, ${zeroTotal} at zero` : ""})
        </h2>
        {orderedCats.map((cat) => {
          const group = grouped.get(cat)!;
          const zeroN = group.filter((i) => i.onHand === 0).length;
          return (
            <details key={cat} style={groupStyle}>
              <summary style={{ cursor: "pointer", fontSize: ".9rem", fontWeight: 600, padding: ".35rem 0", color: "#EEEEF1" }}>
                {cat} <span style={{ color: "#7A7A7D", fontWeight: 400 }}>({group.length}{zeroN > 0 ? `, ${zeroN} at zero` : ""})</span>
              </summary>
              <ul style={{ display: "grid", gap: ".4rem", margin: ".2rem 0 .6rem" }}>
                {group.map((it) => (
                  <li key={it.id} style={{ ...row, flexWrap: "wrap" }}>
                    <span style={{ flex: 1, minWidth: 140, color: it.onHand === 0 ? "#f87171" : "#EEEEF1" }}>
                      {it.name}
                      {it.lowStock && (
                        <span style={{ color: "#f87171", fontSize: ".72rem", marginLeft: ".4rem" }}>● need</span>
                      )}
                    </span>
                    <form action={adjustOnHandAction} style={{ display: "flex", alignItems: "center", gap: ".3rem" }}>
                      <input type="hidden" name="itemId" value={it.id} />
                      <button name="delta" value="-1" disabled={it.onHand <= 0} title="used one" aria-label={`one fewer ${it.name}`} style={stepBtn}>−</button>
                      <span style={{ minWidth: 26, textAlign: "center", fontSize: ".85rem", color: it.onHand === 0 ? "#f87171" : "#EEEEF1" }}>
                        {it.onHand}
                      </span>
                      <button name="delta" value="1" disabled={it.onHand >= 99} title="got one more" aria-label={`one more ${it.name}`} style={stepBtn}>+</button>
                    </form>
                    <form action={setOnHandAction} style={{ display: "flex", alignItems: "center", gap: ".3rem" }}>
                      <input type="hidden" name="itemId" value={it.id} />
                      <input
                        name="onHand"
                        type="number"
                        min={0}
                        max={99}
                        defaultValue={it.onHand}
                        title="set exact count" aria-label={`exact count of ${it.name}`}
                        style={{ ...input, width: 60, padding: ".3rem .45rem", fontSize: ".82rem" }}
                      />
                      <button style={smallBtn}>Set</button>
                    </form>
                  </li>
                ))}
              </ul>
            </details>
          );
        })}
        {items.length === 0 && <p style={{ color: "#7A7A7D" }}>No items yet.</p>}
      </section>
    </main>
  );
}
