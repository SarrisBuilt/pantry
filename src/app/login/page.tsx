import { redirect } from "next/navigation";
import { AlertTriangle } from "lucide-react";
import { authConfigError, createSession, getSession, verifyCredentials } from "@/lib/auth";
import { clientIp, loginLockRemaining, recordLoginAttempt, recordLoginSuccess } from "@/lib/login-rate-limit";
import { DEFAULT_HOUSEHOLD_ID, withHouseholdScope } from "@/lib/tenant";
import { PantryMark } from "../parts";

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
    <main className="glass-pop w-full max-w-[380px] rounded-2xl border border-line-strong p-6 shadow-[var(--hi),var(--shadow-md)] sm:p-8">
      <div className="mb-6 grid justify-items-center gap-1 text-center">
        <PantryMark size={48} />
        <h1 className="mt-3 text-xl font-semibold tracking-tight">Pantry</h1>
        <p className="text-sm text-text-2">Household grocery &amp; cart planner</p>
      </div>
      {error && (
        <p role="alert" className="mb-4 flex gap-2 rounded-lg border border-bad-line bg-bad-lo px-3 py-2.5 text-[0.84rem] text-bad">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          {ERRORS[error] ?? "Wrong username or password."}
        </p>
      )}
      <form action={loginAction} className="grid gap-4">
        <label className="field">
          Username
          <input name="username" type="text" autoFocus required autoComplete="username" className="field-input" />
        </label>
        <label className="field">
          Password
          <input name="password" type="password" required autoComplete="current-password" className="field-input" />
        </label>
        <button className="btn btn-primary mt-1 w-full">Sign in</button>
      </form>
    </main>
  );
}
