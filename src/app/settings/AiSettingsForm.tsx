"use client";
import { useActionState, useState } from "react";
import type { AiChoice } from "@/lib/ai";
import { saveAiPrefsAction, type AiPrefsResult } from "../actions";
import { submitKeeping } from "../submitKeeping";
import { okText } from "../ui";

const MODE_LABELS = { subscription: "Subscription", api: "API" } as const;

/**
 * Picks the mode, when there is something to pick, and the model for each job.
 * `active`: the key of the choice in use, or null when the saved one is gone.
 * Then nothing is preselected: a mode decides who pays.
 */
export function AiSettingsForm({ choices, active }: { choices: AiChoice[]; active: string | null }) {
  const [state, action, pending] = useActionState<AiPrefsResult | null, FormData>(saveAiPrefsAction, null);
  const [key, setKey] = useState(active);
  const choice = choices.find((c) => c.key === key) ?? choices.find((c) => c.key === active);

  return (
    <form onSubmit={submitKeeping(action)} className="grid gap-4">
      {choices.length > 1 || !choice || !active ? (
        <fieldset className="grid min-w-0 gap-1.5">
          <legend className="mb-1.5 text-[0.78rem] font-medium">Use AI through</legend>
          <div className="flex flex-wrap gap-1 justify-self-start rounded-xl border border-line bg-bg-2 p-1">
            {choices.map((c) => (
              <label
                key={c.key}
                className={`inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg px-4 text-sm font-semibold transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-brand ${
                  c === choice ? "bg-brand text-brand-on" : "text-text-2 hover:bg-bg-3 hover:text-text-1"
                }`}
              >
                <input type="radio" name="choice" value={c.key} checked={c === choice} onChange={() => setKey(c.key)} className="sr-only" />
                {MODE_LABELS[c.mode]}
              </label>
            ))}
          </div>
        </fieldset>
      ) : (
        <input type="hidden" name="choice" value={choice.key} />
      )}
      {choice && (
        <>
          <p>
            Provider: <span className="text-text-1">{choice.label}</span>.{" "}
            {choice.mode === "subscription"
              ? "Runs on the subscription this server's CLI is signed in to, and never falls back to an API key. How much of it is used is not tracked here. Needs Pantry on local Node, not Docker."
              : "Each request is billed to your own API key, or runs on your own server."}
          </p>
          {/* A new key per choice, so that each list starts on its own saved model. */}
          <div key={choice.key} className="grid gap-4 sm:grid-cols-2">
            {([["recipe", "Recipe model", choice.recipeModel], ["matcher", "Matcher model", choice.matcherModel]] as const).map(([name, label, model]) => (
              <label key={name} className="field">
                {label}
                <select name={name} defaultValue={model} className="field-input">
                  {choice.models.map((m) => <option key={m}>{m}</option>)}
                </select>
              </label>
            ))}
          </div>
        </>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <button disabled={pending || !choice} className="btn btn-secondary">{pending ? "Saving…" : "Save"}</button>
        {state && !pending && <p role="status" className={`text-[0.8rem] ${okText(state.ok)}`}>{state.message}</p>}
      </div>
    </form>
  );
}
