import Link from "next/link";

// Tab bar shared by /recipes (suggestions) and /recipes/favorites.
export function RecipeTabs({ active, favoriteCount }: { active: "suggestions" | "favorites"; favoriteCount: number }) {
  return (
    <nav aria-label="Recipes" className="flex gap-1 justify-self-start rounded-xl border border-line bg-bg-2 p-1">
      <Tab href="/recipes" active={active === "suggestions"}>Suggestions</Tab>
      <Tab href="/recipes/favorites" active={active === "favorites"}>
        Favorites
        {favoriteCount > 0 && (
          <span className={`rounded-full px-1.5 font-mono text-xs tabular-nums ${active === "favorites" ? "border border-brand-on/40" : "bg-bg-4"}`}>{favoriteCount}</span>
        )}
      </Tab>
    </nav>
  );
}

function Tab({ href, active, children }: { href: string; active: boolean; children: React.ReactNode }) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={`inline-flex min-h-9 items-center gap-1.5 rounded-lg px-4 text-sm font-semibold transition-colors ${
        active ? "bg-brand text-brand-on" : "text-text-2 hover:bg-bg-3 hover:text-text-1"
      }`}
    >
      {children}
    </Link>
  );
}
