import { checkSubscriptions } from "@/lib/ai";
import { enabledSubs, householdAi } from "@/lib/ai-prefs";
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

/** Rendered on its own, since checking the CLIs can take some seconds. */
export async function AiSection({ aiPrefs }: { aiPrefs: unknown }) {
  const subs = await checkSubscriptions();
  const ai = householdAi(aiPrefs, subs);
  const on = enabledSubs(aiPrefs);
  return (
    <AiCard state={ai.state}>
      {ai.state === "disabled" && (
        <p>
          Lists, inventory, prices, exact-product links and cart fills all work without AI. To add recipes and close
          matches at other stores, turn on a subscription CLI below, or bring your own API key: set{" "}
          <code>ANTHROPIC_API_KEY</code>, <code>OPENAI_API_KEY</code> or <code>GEMINI_API_KEY</code> in <code>.env</code>, or{" "}
          <code>AI_BASE_URL</code> and <code>AI_MODEL</code> for a local server such as Ollama.
        </p>
      )}
      {ai.state === "invalid" && <p role="alert" className="text-warn wrap-anywhere">{ai.error}</p>}
      {ai.state === "unavailable" && <p role="alert" className="text-warn wrap-anywhere">{ai.error} Nothing is sent until then.</p>}
      {/* Only what the page shows: the models are in the form below. */}
      <SubscriptionList rows={subs.map(({ provider, label, connected, note }) => ({ provider, label, connected, note, on: on.includes(provider) }))} />
      {"choices" in ai && ai.choices.length > 0 && (
        <>
          <AiSettingsForm choices={ai.choices} active={ai.state === "ready" ? ai.key : null} />
          <p>API providers come from <code>.env</code>. Their connection is not tested here.</p>
        </>
      )}
      <p className="text-[0.8rem] text-text-3"><EnvReloadHint /></p>
    </AiCard>
  );
}
