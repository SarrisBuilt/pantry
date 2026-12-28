// Small helpers every page shares. The look itself lives in globals.css.

/** On a <summary>: hides the native marker, since each one draws its own chevron. */
export const summaryReset = "list-none [&::-webkit-details-marker]:hidden";

export const okText = (ok: boolean) => (ok ? "text-ok" : "text-bad");
export const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
