import type { CSSProperties } from "react";

// The handful of inline styles every page shares.
export const card: CSSProperties = { border: "1px solid #262629", borderRadius: 12, padding: "1.1rem 1.25rem", background: "#111", minWidth: 0 };
export const h1: CSSProperties = { fontSize: "1.5rem", fontWeight: 700 };
export const h2: CSSProperties = { fontSize: ".95rem", fontWeight: 600, marginBottom: ".75rem" };
export const input: CSSProperties = { background: "#0A0A0D", border: "1px solid #333", borderRadius: 8, padding: ".5rem .6rem", color: "#EEEEF1", minWidth: 0, maxWidth: "100%" };
export const btn: CSSProperties = { background: "#262629", border: "1px solid #333", borderRadius: 8, padding: ".5rem .9rem", color: "#fff", cursor: "pointer", fontWeight: 600 };
export const smallBtn: CSSProperties = { ...btn, padding: ".35rem .7rem", fontSize: ".78rem" };
export const primaryBtn: CSSProperties = { ...btn, background: "#92E393", border: "none", color: "#0A0A0D" };
export const stepBtn: CSSProperties = { background: "#262629", border: "1px solid #333", borderRadius: 8, width: 34, height: 34, lineHeight: 1, color: "#fff", cursor: "pointer", fontSize: "1rem" };
export const row: CSSProperties = { display: "flex", alignItems: "center", gap: ".6rem", padding: ".35rem 0", borderBottom: "1px solid #1a1a1a" };
export const group: CSSProperties = { border: "1px solid #262629", borderRadius: 10, background: "#161618", padding: ".35rem .8rem", marginBottom: ".6rem" };
export const muted: CSSProperties = { color: "#8A8A8E", fontSize: ".82rem" };
export const pageHeader: CSSProperties = { display: "flex", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: ".3rem 1rem" };
export const navLink: CSSProperties = { color: "#8A8A8E", fontSize: ".8rem" };

export const okColor = (ok: boolean) => (ok ? "#92E393" : "#f87171");
export const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
