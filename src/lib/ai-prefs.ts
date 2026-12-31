import { z } from "zod";
import { getAiStatus, type AiChoice, type AiMode, type AiStatus } from "@/lib/ai";

// What a household picked in Stores & settings, kept in Household.aiPrefs. It
// only ever chooses among what .env sets up. A model that is not on offer any
// more is ignored, and the .env default counts again. A mode is not: the other
// one is paid for in another way, so AI stops until somebody picks again.

const optional = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);
const Prefs = z.object({
  mode: optional(z.enum(["api", "subscription"])),
  /** By `${mode}:${provider}`, so that each provider keeps its own picks. */
  models: optional(z.record(z.string(), z.object({ recipe: optional(z.string()), matcher: optional(z.string()) }).catch({}))),
});
export type AiPrefs = z.infer<typeof Prefs>;

/** Read stored preferences: anything missing or malformed is as if it was never picked. */
export const readAiPrefs = (json: unknown): AiPrefs => Prefs.catch({}).parse(json);

/** The mode this household picked is gone. `choices` is what it can pick instead. */
type AiUnavailable = { state: "unavailable"; savedMode: AiMode; error: string; choices: AiChoice[] };

/** The AI status as this household has it: its mode, and its models in every choice. */
export function aiForHousehold(json: unknown): AiStatus | AiUnavailable {
  const ai = getAiStatus();
  if (ai.state !== "ready") return ai;
  const prefs = readAiPrefs(json);
  const choices = ai.choices.map((c): AiChoice => {
    const saved = prefs.models?.[c.key];
    const pick = (model: string | undefined, fallback: string) => (model && c.models.includes(model) ? model : fallback);
    return { ...c, recipeModel: pick(saved?.recipe, c.recipeModel), matcherModel: pick(saved?.matcher, c.matcherModel) };
  });
  const mode = prefs.mode ?? ai.mode;
  const active = choices.find((c) => c.mode === mode);
  if (!active) {
    const name = mode === "api" ? "API" : "Subscription";
    const error = `This household's saved AI mode (${name}) is no longer configured in .env. Choose an available AI mode in Stores & settings to resume AI features.`;
    return { state: "unavailable", savedMode: mode, error, choices };
  }
  return { state: "ready", ...active, choices };
}

/** The preferences with one form's picks added, or why they cannot be saved. */
export function changeAiPrefs(
  json: unknown,
  picked: { choice: unknown; recipe: unknown; matcher: unknown },
): { prefs: AiPrefs } | { error: string } {
  const ai = getAiStatus();
  const choice = ai.state === "ready" ? ai.choices.find((c) => c.key === picked.choice) : undefined;
  if (ai.state !== "ready" || !choice) return { error: "That AI provider is not set up any more. Reload the page and try again." };
  const recipe = choice.models.find((m) => m === picked.recipe);
  const matcher = choice.models.find((m) => m === picked.matcher);
  if (!recipe || !matcher) return { error: `That model is not on the list for ${choice.label}. Reload the page and try again.` };
  // The mode is kept even when it was the only one: saving is agreeing to how it
  // is paid for, and a later change of .env must not move the household to another.
  return { prefs: { mode: choice.mode, models: { ...readAiPrefs(json).models, [choice.key]: { recipe, matcher } } } };
}
