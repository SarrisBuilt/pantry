import { redirect } from "next/navigation";
import { authConfigError, createSession, getSession, verifyCredentials } from "@/lib/auth";
import { clientIp, loginLockRemaining, recordLoginAttempt, recordLoginSuccess } from "@/lib/login-rate-limit";
import { DEFAULT_HOUSEHOLD_ID, withHouseholdScope } from "@/lib/tenant";
import { h1, input, primaryBtn } from "../ui";

export const dynamic = "force-dynamic";

async function loginAction(formData: FormData) {
  "use server";
  const username = String(formData.get("username") ?? "");
  const password = String(formData.get("password") ?? "");
  const configError = authConfigError();
  if (configError) {
    console.error(`[login] ${configError}. Fix it in .env and restart.`);
    redirect("/login?error=config");
  }
  const key = await clientIp();
  if (loginLockRemaining(key) > 0) redirect("/login?error=locked");
  recordLoginAttempt(key);
  if (!(await verifyCredentials(username, password))) redirect("/login?error=1");
  recordLoginSuccess(key);

  // One household per install: the session is bound to it, and it has to exist.
  const household = await withHouseholdScope(DEFAULT_HOUSEHOLD_ID, (tx) =>
    tx.household.findUnique({ where: { id: DEFAULT_HOUSEHOLD_ID } }),
  );
  if (!household) redirect("/login?error=nohousehold");
  await createSession("owner", household.id);
  redirect("/");
}

const ERRORS: Record<string, string> = {
  config: "Login is not configured yet. The server log says which setting to fix.",
  locked: "Too many attempts. Try again in about 15 minutes.",
  nohousehold: "The household has not been created yet. Run npm run db:init.",
};

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const { error } = await searchParams;
  // Checks the session itself, not just that a cookie exists: an expired one
  // would otherwise bounce between here and the dashboard for ever.
  if (await getSession()) redirect("/");

  return (
    <main style={{ maxWidth: 360, margin: "12vh auto", display: "grid", gap: "1rem" }}>
      <h1 style={{ ...h1, fontSize: "1.25rem" }}>Pantry</h1>
      {error && (
        <p role="alert" style={{ color: "#f87171", fontSize: ".85rem" }}>
          {ERRORS[error] ?? "Wrong username or password."}
        </p>
      )}
      <form action={loginAction} style={{ display: "grid", gap: ".6rem" }}>
        <input
          name="username"
          type="text"
          placeholder="Username"
          aria-label="Username"
          autoFocus
          required
          autoComplete="username"
          style={input}
        />
        <input
          name="password"
          type="password"
          placeholder="Password"
          aria-label="Password"
          required
          autoComplete="current-password"
          style={input}
        />
        <button style={primaryBtn}>
          Sign in
        </button>
      </form>
    </main>
  );
}
