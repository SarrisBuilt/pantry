// Tab bar shared by /recipes (suggestions) and /recipes/favorites.
export function RecipeTabs({ active, favoriteCount }: { active: "suggestions" | "favorites"; favoriteCount: number }) {
  return (
    <nav style={{ display: "flex", gap: ".4rem", borderBottom: "1px solid #262629", paddingBottom: 0 }}>
      <Tab href="/recipes" label="Suggestions" active={active === "suggestions"} />
      <Tab href="/recipes/favorites" label={`Favorites${favoriteCount > 0 ? ` (${favoriteCount})` : ""}`} active={active === "favorites"} />
    </nav>
  );
}

function Tab({ href, label, active }: { href: string; label: string; active: boolean }) {
  return (
    <a
      href={href}
      style={{
        padding: ".45rem .9rem",
        fontSize: ".85rem",
        fontWeight: 600,
        color: active ? "#0A0A0D" : "#AAAAAD",
        background: active ? "#92E393" : "transparent",
        borderRadius: "8px 8px 0 0",
        textDecoration: "none",
      }}
    >
      {label}
    </a>
  );
}
