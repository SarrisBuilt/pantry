import { checkSubscriptions } from "@/lib/ai";
import { allProviders, enabledSubs, householdAi, type ApiRow } from "@/lib/ai-prefs";
import { EnvReloadHint } from "../parts";
import { AiSettingsForm, SubscriptionList } from "./AiSettingsForm";

const BADGES = {
  checking: ["Checking…", "text-text-3"],
  disabled: ["Off (optional)", "text-text-3"],
  invalid: ["Needs a fix", "border-warn-line bg-warn-lo text-warn"],
  unavailable: ["Pick a provider", "border-warn-line bg-warn-lo text-warn"],
  ready: ["Configured", "border-brand-line bg-brand-lo text-brand"],
} as const;

/** The card around it all. On its own it is what shows while the CLIs are being checked. */
export function AiCard({ state = "checking", children }: { state?: keyof typeof BADGES; children?: React.ReactNode }) {
  const [badge, tone] = BADGES[state];
  return (
    <section className="surface-card grid min-w-0 gap-4 p-4 text-[0.84rem] leading-relaxed text-text-2 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h2 className="text-base font-semibold tracking-tight text-text-1">AI provider</h2>
        <span className={`badge ${tone}`}>{badge}</span>
      </div>
      {children ?? <p role="status">Looking at how the subscription CLIs on this server are signed in.</p>}
    </section>
  );
}

const API_BADGES = {
  configured: ["Configured", "border-brand-line bg-brand-lo text-brand"],
  excluded: ["Excluded", "text-text-3"],
  invalid: ["Needs a fix", "border-warn-line bg-warn-lo text-warn"],
  unset: ["Not set", "text-text-3"],
} as const;

/** What .env has for each API provider. Never the key itself. */
function ApiList({ rows }: { rows: ApiRow[] }) {
  return (
    <div className="grid min-w-0 gap-2">
      <h3 className="text-[0.95rem] font-semibold tracking-tight text-text-1">API keys &amp; local servers</h3>
      <ul className="surface-raised divide-y divide-line">
        {rows.map(({ key, label, status, note }) => (
          <li key={key} className="grid gap-1 px-3.5 py-2.5">
            <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
              <span className={`font-medium ${status === "configured" ? "text-text-1" : "text-text-3"}`}>{label}</span>
              <span className={`badge ${API_BADGES[status][1]}`}>{API_BADGES[status][0]}</span>
            </span>
            {note && <p className="text-[0.8rem] text-text-3 wrap-anywhere">{note}</p>}
          </li>
        ))}
      </ul>
      <p className="text-[0.8rem] text-text-3">
        These come from <code>.env</code>. Their connection is not tested here, and a key is never shown. <EnvReloadHint />
      </p>
    </div>
  );
}

/** Rendered on its own, since checking the CLIs can take some seconds. */
export async function AiSection({ aiPrefs }: { aiPrefs: unknown }) {
  const subs = await checkSubscriptions();
  const ai = householdAi(aiPrefs, subs);
  const on = enabledSubs(aiPrefs);
  const { apis, options } = allProviders(aiPrefs, subs);
  return (
    <AiCard state={ai.state}>
      {ai.state === "disabled" && (
        <p>
          Lists, inventory, prices, exact-product links and cart fills all work without AI. To add recipes and close
          matches at other stores, turn on a subscription CLI, or set up your own API key or a local server such as Ollama.
        </p>
      )}
      {ai.state === "invalid" && <p role="alert" className="text-warn wrap-anywhere">{ai.error}</p>}
      {ai.state === "unavailable" && <p role="alert" className="text-warn wrap-anywhere">{ai.error} Nothing is sent until then.</p>}
      {/* Only what the page shows: the models are in the form below. */}
      <SubscriptionList rows={subs.map(({ provider, label, connected, note }) => ({ provider, label, connected, note, on: on.includes(provider) }))} />
      <ApiList rows={apis} />
      <AiSettingsForm choices={"choices" in ai ? ai.choices : []} options={options} active={ai.state === "ready" ? ai.key : null} />
    </AiCard>
  );
}
