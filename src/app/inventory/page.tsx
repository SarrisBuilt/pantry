import { ChevronRight, Minus, Plus } from "lucide-react";
import { requireSession } from "@/lib/auth";
import { withHouseholdScope } from "@/lib/tenant";
import { groupByCategory } from "@/lib/categories";
import { adjustOnHandAction, setOnHandAction } from "../actions";
import { Kpi, PageHeader } from "../parts";
import { summaryReset } from "../ui";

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
    <main className="grid gap-5 sm:gap-6">
      <PageHeader title="Inventory">What is in the house. An item that reaches zero is marked need.</PageHeader>

      <dl className="grid grid-cols-3 gap-3">
        <Kpi label="Total items" value={items.length} />
        <Kpi label="In stock" value={items.length - zeroTotal} tone="text-ok" />
        <Kpi label="At zero" value={zeroTotal} tone={zeroTotal > 0 ? "text-bad" : undefined} />
      </dl>

      <section className="grid min-w-0 gap-3">
        <h2 className="text-base font-semibold tracking-tight">On hand</h2>
        {orderedCats.map((cat) => {
          const group = grouped.get(cat)!;
          const zeroN = group.filter((i) => i.onHand === 0).length;
          return (
            <details key={cat} className="group/aisle surface-card">
              <summary className={`${summaryReset} flex min-h-12 items-center gap-2.5 rounded-2xl px-3.5 py-2 transition-colors hover:bg-bg-2 sm:px-4`}>
                <ChevronRight className="size-4 shrink-0 text-text-3 transition-transform group-open/aisle:rotate-90" />
                <span className="min-w-0 text-[0.95rem] font-medium wrap-anywhere">{cat}</span>
                <span className="badge font-mono tabular-nums">{group.length}</span>
                {zeroN > 0 && <span className="badge ml-auto shrink-0 border-warn-line bg-warn-lo text-warn">{zeroN} at zero</span>}
              </summary>
              <ul className="px-3.5 pb-1.5 sm:px-4">
                {group.map((it) => (
                  <li key={it.id} className="flex flex-wrap items-center gap-x-3 gap-y-2.5 border-t border-line py-3">
                    <span className="flex min-w-0 flex-1 basis-full items-center gap-2 sm:basis-0">
                      <span className={`min-w-0 text-[0.92rem] font-medium wrap-anywhere ${it.onHand === 0 ? "text-bad" : ""}`}>{it.name}</span>
                      {it.lowStock && <span className="badge shrink-0 border-bad-line bg-bad-lo text-bad">need</span>}
                    </span>
                    <form action={adjustOnHandAction} className={`stepper ${it.onHand === 0 ? "border-bad-line" : ""}`}>
                      <input type="hidden" name="itemId" value={it.id} />
                      <button name="delta" value="-1" disabled={it.onHand <= 0} title="used one" aria-label={`one fewer ${it.name}`}>
                        <Minus className="size-3.5" />
                      </button>
                      <span className={it.onHand === 0 ? "font-semibold text-bad" : ""}>{it.onHand}</span>
                      <button name="delta" value="1" disabled={it.onHand >= 99} title="got one more" aria-label={`one more ${it.name}`}>
                        <Plus className="size-3.5" />
                      </button>
                    </form>
                    <form action={setOnHandAction} className="ml-auto flex items-center gap-1.5 sm:ml-0">
                      <input type="hidden" name="itemId" value={it.id} />
                      <input
                        name="onHand"
                        type="number"
                        min={0}
                        max={99}
                        defaultValue={it.onHand}
                        title="set exact count"
                        aria-label={`exact count of ${it.name}`}
                        className="field-input min-h-[34px] w-16 px-2 py-1 font-mono"
                      />
                      <button className="btn btn-sm btn-secondary">Set</button>
                    </form>
                  </li>
                ))}
              </ul>
            </details>
          );
        })}
        {items.length === 0 && <p className="surface-card p-5 text-sm text-text-3">No items yet.</p>}
      </section>
    </main>
  );
}
