"use client";
import { useActionState, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { AiChoice } from "@/lib/ai";
import type { ProviderOption } from "@/lib/ai-prefs";
import { addApiModelAction, refreshSubscriptionsAction, removeApiModelAction, saveAiPrefsAction, setSubscriptionAction, type AiPrefsResult } from "../actions";
import { fieldsKey, ModelFields, ProviderOptions } from "../ModelFields";
import { submitKeeping } from "../submitKeeping";
import { okText } from "../ui";

/** A subscription CLI as this page shows it. `note` says why it is not connected. */
export type SubscriptionRow = { provider: string; label: string; connected: boolean; note: string; on: boolean };

const Result = ({ state, pending }: { state: AiPrefsResult | null; pending: boolean }) =>
  state && !pending && <p role="status" className={`text-[0.8rem] wrap-anywhere ${okText(state.ok)}`}>{state.message}</p>;

/** What the CLIs on this server are signed in to, and a switch for each. */
export function SubscriptionList({ rows }: { rows: SubscriptionRow[] }) {
  const [state, refresh, pending] = useActionState<AiPrefsResult | null>(refreshSubscriptionsAction, null);
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h3 className="text-[0.95rem] font-semibold tracking-tight text-text-1">Connected subscription CLIs</h3>
        <form action={refresh} className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <Result state={state} pending={pending} />
          <button disabled={pending} aria-busy={pending} className="btn btn-sm btn-secondary">
            <RefreshCw className={`size-3.5 shrink-0 ${pending ? "animate-spin" : ""}`} />
            {pending ? "Checking…" : "Refresh"}
          </button>
        </form>
      </div>
      <ul className="surface-raised divide-y divide-line">
        {rows.map((row) => <SubscriptionSwitch key={row.provider} row={row} />)}
      </ul>
      <p className="text-[0.8rem] text-text-3">
        Off until you turn one on. A subscription never falls back to an API key, and how much of it is used is not tracked here.
        Needs Pantry on local Node, not Docker.
      </p>
    </div>
  );
}

function SubscriptionSwitch({ row: { provider, label, connected, note, on } }: { row: SubscriptionRow }) {
  const [state, action, pending] = useActionState<AiPrefsResult | null, FormData>(setSubscriptionAction, null);
  return (
    <li className="grid gap-1 px-3.5 py-2.5">
      <form action={action} className="flex items-center gap-3">
        <input type="hidden" name="provider" value={provider} />
        <input type="hidden" name="on" value={on ? "0" : "1"} />
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className={`font-medium ${connected || on ? "text-text-1" : "text-text-3"}`}>{label}</span>
          <span className={`badge ${connected ? "border-brand-line bg-brand-lo text-brand" : on ? "border-warn-line bg-warn-lo text-warn" : "text-text-3"}`}>
            {connected ? "Connected" : "Not connected"}
          </span>
        </span>
        <span aria-hidden="true" className="w-7 text-right text-[0.8rem] font-medium text-text-3">{on ? "On" : "Off"}</span>
        {/* One that is not connected can still be turned off. */}
        <button
          role="switch"
          aria-checked={on}
          aria-label={`Use ${label}`}
          disabled={pending || (!on && !connected)}
          className={`inline-flex h-6 w-11 shrink-0 items-center rounded-full border p-0.5 transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
            on ? "border-brand bg-brand" : "border-(--field-line) bg-bg-3"
          }`}
        >
          <span className={`size-4.5 rounded-full transition-transform ${on ? "translate-x-5 bg-brand-on" : "bg-text-2"}`} />
        </button>
      </form>
      {!connected && note && <p className="text-[0.8rem] text-text-3 wrap-anywhere">{note}</p>}
      {/* When it worked, the switch says so. */}
      {state && !state.ok && <Result state={state} pending={pending} />}
    </li>
  );
}

/**
 * Picks the provider, and the model and effort for each job. `active`: the key
 * of the choice in use, or null when the saved one is gone. Then nothing is
 * preselected: a provider decides who pays. `options`: every provider, so that
 * the list also shows what cannot be picked, and why.
 */
export function AiSettingsForm({ choices, options, active }: { choices: AiChoice[]; options: ProviderOption[]; active: string | null }) {
  const [state, action, pending] = useActionState<AiPrefsResult | null, FormData>(saveAiPrefsAction, null);
  const [key, setKey] = useState(active);
  const choice = choices.find((c) => c.key === key) ?? choices.find((c) => c.key === active);

  return (
    <div className="grid min-w-0 gap-4">
      <form onSubmit={submitKeeping(action)} className="grid gap-4">
        <label className="field sm:max-w-sm">
          Active provider
          <select name="choice" value={choice?.key ?? ""} onChange={(e) => setKey(e.target.value)} className="field-input">
            {!choice && <option value="" disabled>Pick one</option>}
            <ProviderOptions options={options} />
          </select>
        </label>
        {choices.length === 0 && <p>None can be picked yet. Turn on a connected subscription CLI, or set up an API provider.</p>}
        {choice && (
          <>
            <p>
              {choice.mode === "subscription"
                ? "Runs on the subscription this server's CLI is signed in to."
                : "Each request is billed to your own API key, or runs on your own server."}
            </p>
            {([["recipe", "Recipe"], ["matcher", "Matcher"]] as const).map(([role, label]) => (
              <ModelFields key={`${role} ${fieldsKey(choice, role)}`} choice={choice} role={role} label={label} names={{ model: role, effort: `${role}Effort` }} />
            ))}
          </>
        )}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <button disabled={pending || !choice} className="btn btn-secondary">{pending ? "Saving…" : "Save"}</button>
          <Result state={state} pending={pending} />
        </div>
      </form>
      {choice?.mode === "api" && <CustomModels key={choice.key} choice={choice} />}
    </div>
  );
}

/** By API provider: a model ID as an example, and the setting that says which efforts an added model has. */
const CUSTOM: Record<string, [example: string, efforts: string]> = {
  anthropic: ["claude-opus-4-6", "ANTHROPIC_CUSTOM_EFFORTS"],
  openai: ["gpt-5.4", "OPENAI_CUSTOM_EFFORTS"],
  gemini: ["gemini-2.5-pro", "GEMINI_CUSTOM_EFFORTS"],
  "openai-compatible": ["llama3.2-vision:11b", "COMPATIBLE_CUSTOM_EFFORTS"],
};

/** Adds models to an API provider by their ID, and takes those off again. A form of its own, next to the one that saves. */
function CustomModels({ choice }: { choice: AiChoice }) {
  const addForm = useRef<HTMLFormElement>(null);
  // One state for both, so that only the last thing done has a message.
  const [state, act, pending] = useActionState<AiPrefsResult | null, { add: boolean; data: FormData }>(async (prev, { add, data }) => {
    const out = await (add ? addApiModelAction : removeApiModelAction)(prev, data);
    if (add && out.ok) addForm.current?.reset();
    return out;
  }, null);
  const added = choice.customModels ?? [];
  const [example, efforts] = CUSTOM[choice.provider];
  const add = submitKeeping((data) => {
    data.set("model", String(data.get("model")).trim());
    act({ add: true, data });
  });
  const remove = submitKeeping((data) => act({ add: false, data }));

  return (
    <div className="grid min-w-0 gap-2 border-t border-line pt-4">
      <h3 className="text-[0.95rem] font-semibold tracking-tight text-text-1">Custom API models</h3>
      <form ref={addForm} onSubmit={add} className="flex min-w-0 flex-wrap items-end gap-3">
        <input type="hidden" name="choice" value={choice.key} />
        <label className="field min-w-0 flex-[1_1_12rem] sm:max-w-sm">
          Add a model by its ID
          <input
            name="model"
            required
            maxLength={120}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder={example}
            className="field-input font-mono"
          />
        </label>
        <button disabled={pending} className="btn btn-sm btn-secondary">Add</button>
      </form>
      {added.length > 0 && (
        <ul aria-label={`Models added to ${choice.label}`} className="surface-raised divide-y divide-line">
          {added.map(({ id, available }) => (
            <li key={id} className="px-3.5 py-2">
              <form onSubmit={remove} className="flex items-center gap-3">
                <input type="hidden" name="choice" value={choice.key} />
                <input type="hidden" name="model" value={id} />
                <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1">
                  <span className={`min-w-0 font-mono wrap-anywhere ${available ? "text-text-1" : "text-text-3"}`}>{id}</span>
                  {!available && <span className="badge border-warn-line bg-warn-lo text-warn">Unavailable: {`list is full (${choice.models.length} models)`}</span>}
                </span>
                <button disabled={pending} aria-label={`Remove ${id}`} className="btn btn-sm btn-secondary">Remove</button>
              </form>
            </li>
          ))}
        </ul>
      )}
      <Result state={state} pending={pending} />
      <p className="text-[0.8rem] text-text-3">
        Models added here are billed directly to your provider key, or run on your own server. They start on Provider default effort;{" "}
        <code>{efforts}</code> in <code>.env</code> sets which other levels they offer.
      </p>
    </div>
  );
}
