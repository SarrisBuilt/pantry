import "server-only";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import {
  appendCustomApiModels, badApiModelName, checkSubscriptions, CLI_NAMES, findModel, getApiSettings, getEnvAi, MAX_MODELS, providerLabel,
  type AiChoice, type AiMode, type AiRole, type AiStatus, type AiTarget, type Subscription,
} from "@/lib/ai";
import type { CliProvider } from "@/lib/cli-providers";
import { withHouseholdScope } from "@/lib/tenant";

// What a household turned on and picked in Stores & settings, kept in
// Household.aiPrefs. API providers come from .env alone. A subscription is on
// when the household says so, else when .env names it, else off. A saved model
// or effort that is not on offer any more is ignored, and the default counts
// again. A saved provider is not: another one is paid for in another way, so AI
// stops until somebody picks again. API models a household added by their ID are
// kept here too, and never count for a subscription.

const optional = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);
/** Something unreadable under a name is a no: only a clear yes turns a subscription on. */
const onOff = z.boolean().optional().catch(false);
const Prefs = z.object({
  enabledSubs: optional(z.object({ agy: onOff, claude: onOff, codex: onOff })),
  /** `${mode}:${provider}`. Households that saved before there was one have only a mode. */
  route: optional(z.string()),
  mode: optional(z.enum(["api", "subscription"])),
  /** By route, so that each provider keeps its own picks. */
  models: optional(
    z.record(
      z.string(),
      z.object({ recipe: optional(z.string()), recipeEffort: optional(z.string()), matcher: optional(z.string()), matcherEffort: optional(z.string()) }).catch({}),
    ),
  ),
  /** API models the household added itself, by route. */
  customModels: optional(z.record(z.string(), z.array(z.string()).catch([]))),
});
export type AiPrefs = z.infer<typeof Prefs>;

/** Read stored preferences: anything missing or malformed is as if it was never picked. */
export const readAiPrefs = (json: unknown): AiPrefs => Prefs.catch({}).parse(json);

/** The models this household added to one API choice, without any that cannot be used. */
const addedModels = (prefs: AiPrefs, { key, provider }: AiChoice) =>
  [...new Set(prefs.customModels?.[key])].filter((id) => !badApiModelName(provider, id));

/** An API choice with those models: as many as fit on the list, and all of them to remove. What Pantry or .env has too is not the household's. */
function withCustomModels(choice: AiChoice, added: string[]): AiChoice {
  const full = appendCustomApiModels(choice, added);
  const customModels = added
    .filter((id) => !choice.models.some((m) => m.id === id))
    .map((id) => ({ id, available: full.models.some((m) => m.id === id) }));
  return { ...full, customModels };
}

const routeOf = (provider: CliProvider) => `subscription:${provider}`;

/** The routes .env names. */
const envKeys = () => {
  const env = getEnvAi();
  return env.state === "ok" ? env.choices.map((c) => c.key) : [];
};

/** The subscriptions that are on for this household, connected or not. */
export function enabledSubs(json: unknown): CliProvider[] {
  const saved = readAiPrefs(json).enabledSubs;
  const named = envKeys();
  return CLI_NAMES.filter((p) => saved?.[p] ?? named.includes(routeOf(p)));
}

/** What this household set AI to use is not there. `choices` is what it can pick instead. */
type AiUnavailable = { state: "unavailable"; error: string; choices: AiChoice[] };
export type HouseholdAi = AiStatus | AiUnavailable;

/**
 * The route this household is on, whether it can be used or not: the one it
 * saved, else the one .env starts with. When that is to be a subscription and
 * .env names none, it is the only one the household has on; with several on it
 * has to say which. One that saved only a mode, before
 * there were several providers in one, stays where it is as long as there is no
 * doubt which that was: a single one, in .env and in its saved models alike.
 */
function currentRoute(prefs: AiPrefs): string | undefined {
  if (prefs.route) return prefs.route;
  if (!prefs.mode) {
    const env = getEnvAi();
    if (env.state === "invalid") return undefined;
    const on = env.needsSubscription ? enabledSubs(prefs) : [];
    return env.start ?? (on.length === 1 ? routeOf(on[0]) : undefined);
  }
  const candidates = legacyRoutes(prefs);
  return candidates.length === 1 ? candidates[0] : undefined;
}
function legacyRoutes(prefs: AiPrefs): string[] {
  const known = [...envKeys(), ...Object.keys(prefs.models ?? {})];
  return [...new Set(known)].filter((key) => key.startsWith(`${prefs.mode}:`));
}

/** Why the household's own route cannot be used. */
function whyGone(route: string | undefined, prefs: AiPrefs, on: CliProvider[], subs: Subscription[]): string {
  if (!route) {
    if (!prefs.mode) return "No AI provider is picked yet.";
    const saved = `This household's saved AI mode (${prefs.mode === "api" ? "API" : "Subscription"})`;
    return legacyRoutes(prefs).length ? `${saved} does not say which of several providers to use.` : `${saved} is no longer configured in .env.`;
  }
  const cli = CLI_NAMES.find((p) => routeOf(p) === route);
  if (!cli) {
    const api = getApiSettings().find((a) => a.key === route);
    return `This household's AI is set to ${api?.label ?? "a provider Pantry does not know"}, which is ${api?.isSet ? "left out by the settings in .env" : "no longer configured in .env"}.`;
  }
  const set = `This household's AI is set to ${providerLabel(cli)}, which is`;
  if (on.includes(cli)) return `${set} not connected. ${subs.find((s) => s.provider === cli)?.note ?? ""}`.trim();
  return prefs.enabledSubs?.[cli] === false ? `${set} turned off.` : `${set} no longer configured in .env.`;
}

/**
 * The AI status as this household has it: its provider, and its models and
 * efforts in every choice. `subs`: how the subscriptions are doing, from
 * checkSubscriptions, for at least the ones it has on.
 */
export function householdAi(json: unknown, subs: Subscription[]): HouseholdAi {
  const env = getEnvAi();
  if (env.state === "invalid") return env;
  const prefs = readAiPrefs(json);
  const on = enabledSubs(json);
  if (env.needsSubscription && !on.length) return { state: "invalid", error: env.needsSubscription };
  if (!env.choices.length && !on.length && !prefs.route) return { state: "disabled" };

  // What was saved, else what .env starts with. Never whatever happens to be left.
  const route = currentRoute(prefs);
  // Shared model settings are about one CLI: the one in use, or the only one.
  const main = on.find((p) => routeOf(p) === route) ?? (on.length === 1 ? on[0] : undefined);
  const usable = [
    ...on.flatMap((p) => subs.find((s) => s.provider === p)?.[main && p !== main ? "alone" : "choice"] ?? []),
    ...env.choices.filter((c) => c.mode === "api").map((c) => withCustomModels(c, addedModels(prefs, c))),
  ];
  const choices = usable.map((c): AiChoice => {
    const saved = prefs.models?.[c.key];
    const pick = (role: AiRole) => {
      const model = findModel(c.models, saved?.[role]);
      if (!model) return [c[`${role}Model`], c[`${role}Effort`]];
      const effort = saved?.[`${role}Effort`];
      return [model.id, effort && model.efforts.includes(effort) ? effort : model.defaultEffort];
    };
    const [[recipeModel, recipeEffort], [matcherModel, matcherEffort]] = [pick("recipe"), pick("matcher")];
    return { ...c, recipeModel, recipeEffort, matcherModel, matcherEffort };
  });

  const active = choices.find((c) => c.key === route);
  if (active) return { state: "ready", ...active, choices };
  const error = `${whyGone(route, prefs, on, subs)} Choose an available AI provider in Stores & settings to resume AI features.`;
  return { state: "unavailable", error, choices };
}

/** The same, after checking the subscriptions this household has on. Not for inside a transaction: it can start programs. */
export async function aiForHousehold(json: unknown): Promise<HouseholdAi> {
  return householdAi(json, getEnvAi().state === "invalid" ? [] : await checkSubscriptions(enabledSubs(json)));
}

/** An API provider as Stores & settings lists it. `note`: what to do about one that is not configured. */
export type ApiRow = { key: string; label: string; status: "configured" | "excluded" | "invalid" | "unset"; note: string };
/** One line of a provider list. `reason`: why it cannot be picked. */
export type ProviderOption = { key: string; mode: AiMode; label: string; reason?: string };

const API_REASONS = { configured: undefined, excluded: "excluded by .env", invalid: "needs a fix in .env", unset: "not set in .env" };

/**
 * Every provider there is, also the ones this household cannot use now. What can
 * be picked is what householdAi offers, and nothing else. `subs`: all of them.
 */
export function allProviders(json: unknown, subs: Subscription[]): { apis: ApiRow[]; options: ProviderOption[] } {
  const ai = householdAi(json, subs);
  const offered = new Set("choices" in ai ? ai.choices.map((c) => c.key) : []);
  const on = enabledSubs(json);
  const broken = getEnvAi().state === "invalid";
  const named = envKeys();
  const apis = getApiSettings().map(({ key, label, isSet, hint }): ApiRow => {
    if (offered.has(key)) return { key, label, status: "configured", note: "" };
    if (!isSet) return { key, label, status: "unset", note: hint };
    if (broken) return { key, label, status: "invalid", note: "Not used until the problem above is fixed in .env." };
    // Named there, and still not offered: AI_MODE asks for a subscription and none is on.
    return { key, label, status: "excluded", note: named.includes(key) ? "AI_MODE in .env is subscription. Turn on a subscription CLI first." : hint };
  });
  const whyNot = ({ provider, connected }: Subscription) => (!connected ? "not connected" : on.includes(provider) ? "needs a fix in .env" : "off");
  return {
    apis,
    options: [
      ...subs.map((s): ProviderOption => {
        const key = routeOf(s.provider);
        return { key, mode: "subscription", label: s.label, reason: offered.has(key) ? undefined : whyNot(s) };
      }),
      ...apis.map(({ key, label, status }): ProviderOption => ({ key, mode: "api", label, reason: API_REASONS[status] })),
    ],
  };
}

// ---------------------------------------------------------------------------
// Picking

/** One model and effort out of a choice, or why not. Blank: what the choice has for the role. */
function settle(choice: AiChoice, role: AiRole, askedModel: string, askedEffort: string): { model: string; effort: string } | { error: string } {
  const own = choice[`${role}Model`];
  const model = findModel(choice.models, askedModel || own);
  if (!model) return { error: `That model is not on the list for ${choice.label}. Reload the page and pick another one.` };
  const effort = askedEffort || (model.id === own ? choice[`${role}Effort`] : model.defaultEffort);
  if (model.efforts.length ? !model.efforts.includes(effort) : effort) {
    return { error: `${model.label} does not have that effort level. Reload the page and pick again.` };
  }
  return { model: model.id, effort };
}

/** What a form asks for. Blank or missing: what the household saved. */
export type AiPick = { choice?: string; model?: string; effort?: string };

/** Who answers one request of this household, held to what it has on. Anything else is refused, never replaced. */
export function targetFor(ai: Extract<HouseholdAi, { state: "ready" }>, role: AiRole, pick: AiPick = {}): { target: AiTarget } | { error: string } {
  const choice = ai.choices.find((c) => c.key === (pick.choice || ai.key));
  if (!choice) return { error: "That AI provider is turned off or not connected any more. Reload the page and pick again." };
  const settled = settle(choice, role, pick.model ?? "", pick.effort ?? "");
  if ("error" in settled) return settled;
  const custom = findModel(choice.models, settled.model)?.source === "settings";
  return { target: Object.freeze({ mode: choice.mode, provider: choice.provider, ...settled, ...(custom && { custom }) }) };
}

type Change = { prefs: AiPrefs } | { error: string };

/** The preferences with one form's picks added, or why they cannot be saved. */
export function changeAiPrefs(json: unknown, picked: Record<"choice" | "recipe" | "recipeEffort" | "matcher" | "matcherEffort", unknown>, subs: Subscription[]): Change {
  const ai = householdAi(json, subs);
  const choice = "choices" in ai ? ai.choices.find((c) => c.key === picked.choice) : undefined;
  if (!choice) return { error: "That AI provider is not available any more. Reload the page and try again." };
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  if (!text(picked.recipe) || !text(picked.matcher)) return { error: `Pick a model from the list for ${choice.label}.` };
  const recipe = settle(choice, "recipe", text(picked.recipe), text(picked.recipeEffort));
  if ("error" in recipe) return recipe;
  const matcher = settle(choice, "matcher", text(picked.matcher), text(picked.matcherEffort));
  if ("error" in matcher) return matcher;
  const prefs = readAiPrefs(json);
  const models = {
    recipe: recipe.model, ...(recipe.effort && { recipeEffort: recipe.effort }),
    matcher: matcher.model, ...(matcher.effort && { matcherEffort: matcher.effort }),
  };
  // The route is kept even when it was the only one: saving is agreeing to how
  // it is paid for, and a later change of .env must not move the household to
  // another.
  return { prefs: { ...prefs, route: choice.key, mode: choice.mode, models: { ...prefs.models, [choice.key]: models } } };
}

/** The preferences with one subscription turned on or off, or why it cannot be. Off always works; on takes a connected one. */
export function changeSubscription(json: unknown, cli: CliProvider, on: boolean, subs: Subscription[]): Change {
  const sub = subs.find((s) => s.provider === cli);
  if (on && !sub?.connected) return { error: `${providerLabel(cli)} stays off: it is not connected. ${sub?.note ?? ""}`.trim() };
  const prefs = readAiPrefs(json);
  const own = routeOf(cli);
  const current = currentRoute(prefs);
  const env = getEnvAi();
  let route: string | undefined;
  // Without one that .env starts with, the first CLI turned on is also the one
  // to use, and it stays that when others follow.
  if (on && !prefs.route && !prefs.mode && env.state === "ok" && !env.start) route = current ?? (enabledSubs(json).length ? undefined : own);
  // Turned off, AI waits for a new pick, also when .env stops naming this one
  // and what is left there is an API key.
  if (!on && current === own) route = own;
  return { prefs: { ...prefs, enabledSubs: { ...prefs.enabledSubs, [cli]: on }, ...(route && { route, mode: "subscription" as const }) } };
}

/** The API choice a form is about, out of what is on offer now. */
function apiChoice(json: unknown, routeKey: unknown, subs: Subscription[]): { choice: AiChoice } | { error: string } {
  const ai = householdAi(json, subs);
  const choice = "choices" in ai ? ai.choices.find((c) => c.key === routeKey && c.mode === "api") : undefined;
  return choice ? { choice } : { error: "Models can only be added to or removed from an API provider that is set up in .env. Reload the page and try again." };
}

const withAdded = (prefs: AiPrefs, key: string, models: string[]): Change => ({ prefs: { ...prefs, customModels: { ...prefs.customModels, [key]: models } } });

/** The preferences with one more model on the list of an API provider, or why it cannot be there. One that is there already changes nothing. */
export function addCustomApiModel(json: unknown, routeKey: unknown, rawModel: unknown, subs: Subscription[]): Change {
  const found = apiChoice(json, routeKey, subs);
  if ("error" in found) return found;
  const { choice } = found;
  if (typeof rawModel !== "string" || badApiModelName(choice.provider, rawModel)) {
    const gemini = choice.provider === "gemini" ? " For Gemini it is only letters, digits, dots, dashes and underscores." : "";
    return { error: `That is not a model ID Pantry can use. It has 120 characters or less, no spaces, ?, #, % or two dots in a row, and does not start with a dash.${gemini}` };
  }
  const prefs = readAiPrefs(json);
  if (choice.models.some((m) => m.id === rawModel)) return { prefs };
  if (choice.models.length >= MAX_MODELS) return { error: `The list for ${choice.label} is full: ${MAX_MODELS} models, Pantry's own and those from .env included. Remove one first.` };
  return withAdded(prefs, choice.key, [...addedModels(prefs, choice), rawModel]);
}

/** The preferences without a model the household added, or why it has to stay. One in use is never swapped for another here. */
export function removeCustomApiModel(json: unknown, routeKey: unknown, model: unknown, subs: Subscription[]): Change {
  const found = apiChoice(json, routeKey, subs);
  if ("error" in found) return found;
  const { choice } = found;
  const prefs = readAiPrefs(json);
  // Also one that the list has no room for now.
  if (!choice.customModels?.some((m) => m.id === model)) {
    return { error: `Only a model that was added here can be removed from the list for ${choice.label}. Pantry's own stay, and those from .env are changed there.` };
  }
  const saved = prefs.models?.[choice.key];
  const jobs = [saved?.recipe === model && "Recipe", saved?.matcher === model && "Matcher"].filter(Boolean).join(" and ");
  if (jobs) return { error: `${model} is the saved ${jobs} model for ${choice.label}. Pick and save another one there first, then remove it.` };
  return withAdded(prefs, choice.key, addedModels(prefs, choice).filter((id) => id !== model));
}

/** Saves what `change` makes of this household's preferences, unless it finds an error. */
export async function updateAiPrefs(householdId: number, change: (json: unknown) => Change): Promise<Change> {
  return withHouseholdScope(householdId, async (tx) => {
    // Locked before it is read, so that two changes at the same moment build on
    // each other and neither is lost.
    await tx.$queryRaw`SELECT id FROM public."Household" WHERE id = ${householdId} FOR UPDATE`;
    const { aiPrefs } = await tx.household.findUniqueOrThrow({ where: { id: householdId } });
    const out = change(aiPrefs);
    if ("prefs" in out) await tx.household.update({ where: { id: householdId }, data: { aiPrefs: out.prefs as Prisma.InputJsonObject } });
    return out;
  });
}
