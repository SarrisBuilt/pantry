/** What to tell the person when a browser run throws. */
export function botErrorMessage(err: unknown, what: string): string {
  const code = (err as { code?: string } | null)?.code;
  if (code === "NEEDS_AUTH") {
    return "Your Instacart session has expired. Log in again with npm run instacart:login or npm run instacart:import.";
  }
  const message = err instanceof Error ? err.message : String(err);
  return code === "PROFILE_LOCKED" ? message : `${what} failed: ${message}`;
}
