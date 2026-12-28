"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ChefHat, LogOut, Package, ShieldCheck, ShoppingCart, SlidersHorizontal } from "lucide-react";
import { GlobalBotStatus } from "./BotProgress";
import { PantryMark } from "./parts";
import { ThemeToggle } from "./ThemeToggle";

const NAV = [
  { href: "/", label: "Groceries", short: "Groceries", icon: ShoppingCart },
  { href: "/inventory", label: "Inventory", short: "Inventory", icon: Package },
  { href: "/recipes", label: "Recipes", short: "Recipes", icon: ChefHat },
  { href: "/settings", label: "Stores & settings", short: "Stores", icon: SlidersHorizontal },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();

  if (pathname === "/login") {
    return (
      <div id="app-root" className="grid place-items-center">
        <div className="ambient" aria-hidden="true" />
        <div className="fixed right-4 top-3">
          <ThemeToggle />
        </div>
        <div className="grid w-full justify-items-center px-4 py-16">{children}</div>
      </div>
    );
  }

  const isActive = (href: string) => (href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`));
  const current = NAV.find((n) => isActive(n.href));

  return (
    <div id="app-root">
      <div className="ambient" aria-hidden="true" />

      <header className="glass sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-line px-4 sm:px-5">
        <Link href="/" className="flex items-center gap-2.5 rounded-lg font-semibold tracking-tight">
          <PantryMark />
          Pantry
        </Link>
        {current && (
          <span className="hidden items-center gap-3 text-sm text-text-3 md:flex">
            <span aria-hidden="true" className="h-4 w-px bg-line-strong" />
            {current.label}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          <ThemeToggle />
          {/* A plain link: prefetching this one would sign you out. */}
          <a href="/logout" className="btn btn-ghost px-2.5 font-medium">
            <LogOut className="size-4" />
            Sign out
          </a>
        </div>
      </header>

      <div className="flex">
        <aside className="sticky top-14 hidden h-[calc(100dvh-3.5rem)] w-[224px] shrink-0 self-start border-r border-line px-3 py-5 md:flex md:flex-col">
          <nav aria-label="Main" className="grid gap-1">
            {NAV.map(({ href, label, icon: Icon }) => {
              const active = isActive(href);
              return (
                <Link
                  key={href}
                  href={href}
                  aria-current={active ? "page" : undefined}
                  className={`flex min-h-10 items-center gap-3 rounded-lg border px-3 text-sm transition-colors ${
                    active ? "border-brand-line bg-brand-lo font-medium text-brand" : "border-transparent text-text-2 hover:bg-bg-2 hover:text-text-1"
                  }`}
                >
                  <Icon className="size-4 shrink-0" />
                  {label}
                </Link>
              );
            })}
          </nav>
          <p className="badge mt-auto self-start px-2.5 py-1 text-text-3" title="Pantry fills your carts. You review and order on Instacart.">
            <ShieldCheck className="size-3.5 text-brand" />
            Fill-only · Local
          </p>
        </aside>

        <div className="min-w-0 flex-1">
          <div className="mx-auto w-full min-w-0 max-w-[960px] px-4 pb-[calc(6.5rem+env(safe-area-inset-bottom))] pt-5 sm:px-6 sm:pt-7 md:pb-16">{children}</div>
        </div>
      </div>

      <nav aria-label="Main" className="glass-pop fixed inset-x-0 bottom-0 z-40 border-t border-line pb-[env(safe-area-inset-bottom)] md:hidden">
        <div className="grid grid-cols-4">
          {NAV.map(({ href, short, icon: Icon }) => {
            const active = isActive(href);
            return (
              <Link
                key={href}
                href={href}
                aria-current={active ? "page" : undefined}
                className={`relative flex min-h-[60px] flex-col items-center justify-center gap-1 text-[0.7rem] font-medium -outline-offset-2 transition-colors ${
                  active ? "text-brand" : "text-text-2"
                }`}
              >
                {active && <span aria-hidden="true" className="absolute top-0 h-[3px] w-8 rounded-b-full bg-brand" />}
                <Icon className="size-5" />
                {short}
              </Link>
            );
          })}
        </div>
      </nav>

      {/* Signed-in pages only: on /login its polling would just collect 401s. */}
      <GlobalBotStatus />
    </div>
  );
}
