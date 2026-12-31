import type { LucideIcon } from "lucide-react";

// Presentational pieces shared by server and client components.

/** The shelf emblem, same drawing as docs/icon.svg. */
export function PantryMark({ size = 28 }: { size?: number }) {
  return (
    <span className="inline-grid shrink-0 place-items-center rounded-lg border border-brand-line bg-brand-lo text-brand" style={{ width: size, height: size }}>
      <svg viewBox="6 6 52 52" width={size * 0.78} height={size * 0.78} aria-hidden="true">
        <path d="M13 32h38M13 51h38" fill="none" stroke="currentColor" strokeWidth="4" strokeLinecap="round" />
        <g fill="currentColor">
          <rect x="18" y="12" width="11" height="16" rx="2" />
          <circle cx="40.5" cy="21.5" r="6.5" />
          <path d="M17 37h15l-2.5 10h-10z" />
          <rect x="37" y="36" width="9" height="11" rx="2" />
        </g>
      </svg>
    </span>
  );
}

export function PageHeader({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <header className="min-w-0">
      <h1 className="text-2xl font-semibold tracking-tight wrap-anywhere sm:text-[1.75rem]">{title}</h1>
      {children && <p className="mt-1 text-sm text-text-2">{children}</p>}
    </header>
  );
}

/** One number in a summary strip. Goes inside a <dl>. */
export function Kpi({ label, value, tone = "text-text-1" }: { label: string; value: number; tone?: string }) {
  return (
    <div className="surface-card px-4 py-3">
      <dt className="text-xs font-medium text-text-3">{label}</dt>
      <dd className={`mt-1 font-mono text-2xl font-semibold tabular-nums ${tone}`}>{value}</dd>
    </div>
  );
}

/** How to make the app read an edited .env. */
export function EnvReloadHint() {
  return (
    <>
      To load a change to <code>.env</code>, restart the app (local Node) or run{" "}
      <code>docker compose up -d --no-deps --force-recreate app</code> (Docker).
    </>
  );
}

const TONES = {
  brand: { border: "border-brand-line", badge: "border-brand-line bg-brand-lo text-brand" },
  warn: { border: "border-warn-line", badge: "border-warn-line bg-warn-lo text-warn" },
} as const;

/** A card that asks for attention: tinted border, icon badge, title, content. */
export function Callout({
  tone,
  icon: Icon,
  title,
  children,
}: {
  tone: keyof typeof TONES;
  icon: LucideIcon;
  title: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className={`surface-card p-4 sm:p-5 ${TONES[tone].border}`}>
      <div className="flex items-center gap-3">
        <span className={`grid size-8 shrink-0 place-items-center rounded-lg border ${TONES[tone].badge}`}>
          <Icon className="size-4" />
        </span>
        <h2 className="min-w-0 text-[0.95rem] font-semibold tracking-tight">{title}</h2>
      </div>
      <div className="mt-3 text-sm text-text-2">{children}</div>
    </section>
  );
}
