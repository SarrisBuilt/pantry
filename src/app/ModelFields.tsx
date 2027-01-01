"use client";
import { useState } from "react";
import type { AiChoice, AiRole } from "@/lib/ai";
import type { ProviderOption } from "@/lib/ai-prefs";

const EFFORT_LABELS: Record<string, string> = {
  default: "Provider default", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max", ultra: "Ultra",
};

/**
 * The model for one job and, when there is a choice of them, its effort. Starts on
 * what `choice` has for the role: give it a new `key` when that changes.
 */
export function ModelFields({ choice, role, names, label, disabled }: {
  choice: AiChoice;
  role: AiRole;
  names: { model: string; effort: string };
  /** Such as "Recipe". Left out where there is only one job. */
  label?: string;
  disabled?: boolean;
}) {
  const saved = { model: choice[`${role}Model`], effort: choice[`${role}Effort`] };
  const [picked, setPicked] = useState(saved.model);
  const model = choice.models.find((m) => m.id === picked) ?? choice.models.find((m) => m.id === saved.model);
  const title = (word: string) => (label ? `${label} ${word}` : word.charAt(0).toUpperCase() + word.slice(1));

  return (
    <div className="flex min-w-0 flex-wrap items-end gap-3">
      <label className="field min-w-0 flex-[2_1_12rem]">
        {title("model")}
        <select name={names.model} value={model?.id} onChange={(e) => setPicked(e.target.value)} disabled={disabled} className="field-input">
          {choice.models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select>
      </label>
      {model && model.efforts.length > 1 && (
        <label className="field min-w-0 flex-[1_1_8rem]">
          {title("effort")}
          <select
            key={model.id}
            name={names.effort}
            defaultValue={model.id === saved.model ? saved.effort : model.defaultEffort}
            disabled={disabled}
            className="field-input"
          >
            {model.efforts.map((e) => <option key={e} value={e}>{EFFORT_LABELS[e] ?? e}</option>)}
          </select>
        </label>
      )}
    </div>
  );
}

/** So that the fields start over when what is saved for them changes. */
export const fieldsKey = (c: AiChoice, role: AiRole) => [c.key, c[`${role}Model`], c[`${role}Effort`]].join(" ");

/** The options of a provider list, by how each one is paid for. One with a `reason` is there to see, not to pick. */
export function ProviderOptions({ options }: { options: ProviderOption[] }) {
  return ([["subscription", "Subscription"], ["api", "API key or own server"]] as const).map(([mode, label]) => {
    const of = options.filter((o) => o.mode === mode);
    return of.length > 0 && (
      <optgroup key={mode} label={label}>
        {of.map((o) => <option key={o.key} value={o.key} disabled={!!o.reason}>{o.reason ? `${o.label} (${o.reason})` : o.label}</option>)}
      </optgroup>
    );
  });
}
