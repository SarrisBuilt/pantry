import { z } from "zod";
import { askCli, cliMessage, ORCHESTRATOR, probeCli, type CliProvider, type CliSettings, type LiveModel } from "./cli-providers.ts";
import { CliError } from "./cli-exec.ts";
export { MAX_RUN_MS } from "./cli-providers.ts";

// AI access for recipes and cross-store matching; everything else works without
// it. It runs on your own API keys (plain fetch, no vendor SDK), on
// subscriptions through CLIs you are signed in to, or on any mix of them. This
// is the only file that reads the AI settings. They are read on every call,
// never cached. What a household turned on and picked is in ai-prefs.ts.

export type AiMode = "api" | "subscription";
export type AiRole = "recipe" | "matcher";
type HttpProvider = "anthropic" | "openai" | "gemini" | "openai-compatible";
export type AiProvider = HttpProvider | CliProvider;
type OutputMode = "auto" | "json_schema" | "json_object" | "prompt";

/** A model on offer, and how hard it can be told to think. */
export type AiModel = {
  id: string;
  label: string;
  /** Empty when it has no such setting. "default" leaves it to the provider: nothing is sent. */
  efforts: string[];
  /** One of `efforts`, or blank when there are none. */
  defaultEffort: string;
  /** Pantry's own list, .env, the program's own answer, or added by the household in Stores & settings. */
  source: "built-in" | "env" | "live" | "settings";
};
/** One way to reach AI, with the models on offer there. */
export type AiChoice = {
  /** `${mode}:${provider}`, the name it goes by in forms and saved preferences. */
  key: string;
  mode: AiMode;
  provider: AiProvider;
  label: string;
  models: AiModel[];
  /** Every model the household added here that is its own to remove. `available`: whether `models` had room for it. */
  customModels?: { id: string; available: boolean }[];
  recipeModel: string;
  recipeEffort: string;
  matcherModel: string;
  matcherEffort: string;
};
/** Who answers one request. Settled before it starts, and never swapped for another one on an error. */
export type AiTarget = Readonly<Pick<AiChoice, "mode" | "provider"> & {
  model: string;
  effort: string;
  /** Set for a model the household added itself, which .env knows nothing about. */
  custom?: true;
}>;

type AiNotReady = { state: "disabled" } | { state: "invalid"; error: string };
/** What .env sets up. Ready: its default choice, and every one it names, itself included. */
export type AiStatus = AiNotReady | ({ state: "ready"; choices: AiChoice[] } & AiChoice);

/** A choice plus what must stay in this file: the key goes out in a header only. */
type ApiConfig = { choice: AiChoice & { provider: HttpProvider }; label: string; apiKey: string; baseUrl: string; outputMode: OutputMode };
type CliConfig = { choice: AiChoice & { provider: CliProvider }; cli: CliSettings };

// ---------------------------------------------------------------------------
// Settings

const DEFAULT = "default";
const TO_HIGH = [DEFAULT, "low", "medium", "high"];
const TO_XHIGH = [...TO_HIGH, "xhigh"];
const TO_MAX = [...TO_XHIGH, "max"];
const EFFORTS = [DEFAULT, "minimal", ...TO_MAX.slice(1), "ultra"];

/**
 * `prefix`: what the settings about this provider alone start with. `models`:
 * the ones Pantry knows, each with exactly the efforts it takes, or none.
 * `effort`: what they start on when nobody says.
 */
type ProviderInfo = { label: string; prefix: string; recipeModel: string; matcherModel: string; models: Record<string, string[]>; effort: string };

/** `detect`: the setting that says this provider is in use, and that it needs. */
const HTTP: Record<HttpProvider, ProviderInfo & { detect: string }> = {
  anthropic: {
    label: "Anthropic API", prefix: "ANTHROPIC", detect: "ANTHROPIC_API_KEY", recipeModel: "claude-sonnet-4-6", matcherModel: "claude-haiku-4-5", effort: DEFAULT,
    models: {
      "claude-sonnet-4-6": [...TO_HIGH, "max"], "claude-haiku-4-5": [],
      "claude-sonnet-5-5": TO_MAX, "claude-opus-5-5": TO_MAX, "claude-sonnet-5-6": TO_MAX, "claude-opus-5-6": TO_MAX,
    },
  },
  openai: {
    label: "OpenAI API", prefix: "OPENAI", detect: "OPENAI_API_KEY", recipeModel: "gpt-6-luna", matcherModel: "gpt-6-luna", effort: DEFAULT,
    models: { "gpt-6-luna": TO_XHIGH, "gpt-6.1-terra": TO_XHIGH, "gpt-6.2-sol": TO_XHIGH },
  },
  gemini: {
    label: "Gemini API", prefix: "GEMINI", detect: "GEMINI_API_KEY", recipeModel: "gemini-3.5-flash-lite", matcherModel: "gemini-3.5-flash-lite", effort: DEFAULT,
    models: { "gemini-3.5-flash-lite": [DEFAULT, "minimal", "low", "medium", "high"], "gemini-3.8-flash": TO_HIGH },
  },
  // No default model: only the person running the server knows what it serves.
  "openai-compatible": { label: "OpenAI-compatible / local server", prefix: "COMPATIBLE", detect: "AI_BASE_URL", recipeModel: "", matcherModel: "", models: {}, effort: DEFAULT },
};
/** Programs on this machine. Never used because they are installed, only when a setting or a household turns them on. */
const CLI: Record<CliProvider, ProviderInfo> = {
  // Its models are the ones it lists itself, see checkSubscriptions.
  agy: { label: "Antigravity CLI", prefix: "AGY", recipeModel: "Gemini Helium (High)", matcherModel: "Gemini Helium (High)", models: {}, effort: "" },
  claude: { label: "Claude CLI", prefix: "CLAUDE", recipeModel: "sonnet", matcherModel: "sonnet", models: { sonnet: TO_MAX, opus: TO_MAX, haiku: [] }, effort: "high" },
  codex: {
    label: "Codex CLI", prefix: "CODEX", recipeModel: "gpt-6-astra", matcherModel: "gpt-6-astra", effort: "medium",
    models: { "gpt-6-astra": [...TO_MAX, "ultra"], "gpt-5.6-luna": TO_MAX },
  },
};
const HTTP_NAMES = Object.keys(HTTP) as HttpProvider[];
export const CLI_NAMES = Object.keys(CLI) as CliProvider[];
const PROVIDER_NAMES: AiProvider[] = [...HTTP_NAMES, ...CLI_NAMES];
const infoOf = (provider: AiProvider): ProviderInfo => ({ ...HTTP, ...CLI })[provider];
export const providerLabel = (provider: AiProvider) => infoOf(provider).label;
const ALIASES: Record<string, AiProvider> = {
  compatible: "openai-compatible", local: "openai-compatible", antigravity: "agy", "claude-cli": "claude", "codex-cli": "codex",
};
const OUTPUT_MODES: OutputMode[] = ["auto", "json_schema", "json_object", "prompt"];
const KEY_SETTINGS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "AI_API_KEY"];
export const MAX_MODELS = 50;
const MAX_NAME = 120;

const setting = (name: string) => process.env[name]?.trim() ?? "";
const isCli = (p: AiProvider | undefined): p is CliProvider => CLI_NAMES.some((name) => name === p);
const listOf = (text: string) => text.split(",").map((part) => part.trim()).filter(Boolean);

/** A setting that cannot be used. The message never repeats the bad value: it could be a key pasted into the wrong line. */
class SettingsError extends Error {}
const invalid = (error: string): never => {
  throw new SettingsError(error);
};

/**
 * How hard a model can be told to think. One that Pantry does not know takes no more
 * than .env says it does: nothing is guessed. `unsaid`: what it has when .env says nothing.
 */
function effortsOf(provider: AiProvider, model: string, unsaid = [DEFAULT]): string[] {
  if (provider === "agy") return []; // each effort is a model of its own there, such as "Gemini Helium (High)"
  const { models, prefix } = infoOf(provider);
  if (Object.hasOwn(models, model)) return models[model];
  const name = [`${prefix}_CUSTOM_EFFORTS`, "AI_CUSTOM_EFFORTS"].find(setting);
  if (!name) return unsaid;
  const custom = listOf(setting(name).toLowerCase());
  if (custom.some((e) => !EFFORTS.includes(e))) invalid(`${name} in .env must be a list of efforts, separated by commas: ${EFFORTS.join(", ")}.`);
  return [...new Set([DEFAULT, ...custom])];
}

/**
 * A program name to look up in PATH, or a full path, of Windows too. No shell ever
 * sees it, and nothing that would mean something to one is accepted. Only a path
 * with a drive can have spaces and round brackets, as in "C:\\Program Files (x86)".
 */
export function isBinary(s: string): boolean {
  if (/[\p{Cc}"'`$&|;<>[\]{}*?!~#%^]/u.test(s) || s !== s.trim() || s.split(/[\\/]/).includes("..")) return false;
  if (/^[A-Za-z]:[\\/]/.test(s)) return /^.:[^:]*[^:\\/]$/.test(s) && !/[^\S ]/.test(s);
  return /^(?:\/(?!\/)[^\s()\\]*|[^-\s()\\/:][^\s()\\/:]*)$/.test(s);
}

/** Which of the settings that name no provider are about this one, most important first. */
type Shared = ("AI_" | "AI_SUB_")[];

/** An API and a CLI that know each other's model names. */
const SAME_MAKER: Partial<Record<CliProvider, HttpProvider>> = { agy: "gemini", claude: "anthropic", codex: "openai" };

/** Whether a shared model setting can be meant for this CLI: a name it could be started with, and not one of another maker. */
function suits(provider: CliProvider, model: string): boolean {
  if (model.length > MAX_NAME || /\p{Cc}/u.test(model) || model.startsWith("-") || (provider === "agy" && ORCHESTRATOR.test(model))) return false;
  return !PROVIDER_NAMES.some((p) => p !== provider && p !== SAME_MAKER[provider] && Object.hasOwn(infoOf(p).models, model));
}

/**
 * The models of one choice, with the effort each starts on. `picky`: for a CLI
 * that .env does not name, so that a shared setting may well be about another
 * one. What does not suit it is then passed over instead of being an error.
 */
function readModels(provider: AiProvider, info: ProviderInfo, shared: Shared, picky = false) {
  const fits = (model: string) => !picky || !isCli(provider) || suits(provider, model);
  const read = (name: string) => shared.map((prefix) => setting(prefix + name)).find((v) => v && fits(v)) ?? "";
  const legacy = (name: string) => (provider === "anthropic" && shared.length ? setting(name) : "");
  const own = listOf(setting(`${info.prefix}_MODELS`));
  const both = read("MODEL");
  const recipeModel = read("RECIPE_MODEL") || both || legacy("RECIPE_MODEL") || info.recipeModel || own[0] || "";
  const matcherModel = read("MATCHER_MODEL") || both || legacy("MATCHER_MODEL") || info.matcherModel || recipeModel;
  const more = shared.map((prefix) => setting(`${prefix}MODELS`)).find(Boolean) ?? "";
  const extra = [...listOf(more).filter(fits), ...own];

  const named = (setting: string) => [...shared.slice(-1).map((prefix) => prefix + setting), `${info.prefix}_MODELS`];
  const configured = [recipeModel, matcherModel, ...extra].filter(Boolean);
  // To a program, a name that starts with a dash would be an option.
  if (configured.some((m) => m.length > MAX_NAME || /\p{Cc}/u.test(m) || (isCli(provider) && m.startsWith("-")))) {
    invalid(`${named("MODEL and the other model settings").join(", and ")} in .env must be model names of ${MAX_NAME} characters or less, and a list is separated by commas.`);
  }
  if (provider === "agy" && configured.some((m) => ORCHESTRATOR.test(m))) {
    invalid(`${named("MODEL and the other model settings").join(", and ")} in .env cannot name an Orchestrator model. Those run several agents with tools.`);
  }
  const ids = [...new Set([...configured.slice(0, 2), ...Object.keys(info.models), ...extra])];
  if (ids.length > MAX_MODELS) {
    invalid(`${named("MODELS").join(" or ")} in .env makes the list too long. Pantry can offer ${MAX_MODELS} models for a provider, its own included.`);
  }

  const effort = readEffort(`${info.prefix}_EFFORT`, provider, ids) || readEffort("AI_EFFORT");
  const models = ids.map((id): AiModel => {
    const efforts = effortsOf(provider, id);
    // What was asked for, else what the provider starts on, each only where the model has it.
    const defaultEffort = [effort, info.effort, DEFAULT].find((e) => efforts.includes(e)) ?? "";
    return { id, label: id, efforts, defaultEffort, source: Object.hasOwn(info.models, id) ? "built-in" : "env" };
  });
  const startsOn = (id: string) => models.find((m) => m.id === id)?.defaultEffort ?? "";
  return { models, recipeModel, recipeEffort: startsOn(recipeModel), matcherModel, matcherEffort: startsOn(matcherModel) };
}

/**
 * Whether a name typed into the app cannot be a model of this API provider. Slashes
 * and colons are fine ("maker/model" at OpenRouter, "model:tag" in Ollama), except for
 * Gemini, where the name is one part of the address. Nothing a URL reads as more than
 * text gets through for any of them.
 */
export function badApiModelName(provider: string, m: unknown): boolean {
  if (typeof m !== "string" || !m || m.length > MAX_NAME || /[\s\p{Cc}?#%]|^-|\.\./u.test(m)) return true;
  return provider === "gemini" && (m === "." || !/^[A-Za-z0-9._-]+$/.test(m));
}

/**
 * The choice with the models a household added itself after Pantry's own and those
 * from .env, as far as there is room. Never for a subscription: what a CLI takes is
 * not up to a form.
 */
export function appendCustomApiModels(choice: AiChoice, uiModels: string[]): AiChoice {
  const { mode, provider, models } = choice;
  if (mode !== "api") return choice;
  const efforts = (id: string) => {
    try {
      // A server of your own can ignore an effort or take it. The others refuse one they do not know.
      return effortsOf(provider, id, provider === "openai-compatible" ? TO_XHIGH : undefined);
    } catch (err) {
      // A bad ..._CUSTOM_EFFORTS, which .env by itself may have no model for. Nothing is sent then.
      if (err instanceof SettingsError) return [DEFAULT];
      throw err;
    }
  };
  const added = [...new Set(uiModels)]
    .filter((id) => !badApiModelName(provider, id) && !models.some((m) => m.id === id))
    .slice(0, Math.max(0, MAX_MODELS - models.length))
    .map((id): AiModel => {
      const levels = efforts(id);
      return { id, label: id, efforts: levels, defaultEffort: levels[0] ?? "", source: "settings" };
    });
  return added.length ? { ...choice, models: [...models, ...added] } : choice;
}

/** An effort for one provider has to suit one of its models. The one for all of them counts wherever it is known. */
function readEffort(name: string, provider?: AiProvider, models: string[] = []): string {
  const asked = setting(name).toLowerCase();
  const known = provider ? [DEFAULT, ...models.flatMap((id) => effortsOf(provider, id))] : EFFORTS;
  if (!asked || known.includes(asked)) return asked;
  if (provider === "agy") return invalid(`${name} in .env has no use: with agy the effort is part of the model name, such as "Gemini Helium (High)".`);
  return invalid(`${name} in .env is not an effort that can be used there. Use one of: ${[...new Set(known)].join(", ")}.`);
}

function readHttp(provider: HttpProvider, shared: Shared): ApiConfig {
  const info = HTTP[provider];
  const { label, detect } = info;
  const raw = setting(detect);
  if (!raw) invalid(`The AI provider is set to ${provider}, but ${detect} is empty. Set it in .env.`);
  const choice = { key: `api:${provider}`, mode: "api" as const, provider, label, ...readModels(provider, info, shared) };
  if (provider !== "openai-compatible") return { choice, label, apiKey: raw, baseUrl: "", outputMode: "auto" };

  // On the raw text: a bare trailing ? or # leaves url.search and url.hash
  // empty but stays in url.href.
  if (raw.includes("?") || raw.includes("#")) invalid("AI_BASE_URL must not contain a ? or # part.");
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (!url || !["http:", "https:"].includes(url.protocol)) {
    return invalid("AI_BASE_URL must be a full http:// or https:// address, such as http://127.0.0.1:11434/v1.");
  }
  if (url.username || url.password) {
    invalid("AI_BASE_URL must not contain a username or password. Put the key in AI_API_KEY instead.");
  }
  if (/\/chat\/completions\/*$/i.test(url.pathname)) {
    invalid("AI_BASE_URL must be only the API base prefix, such as http://127.0.0.1:11434/v1, without /chat/completions at the end.");
  }
  if (!choice.recipeModel) invalid("AI_BASE_URL needs a model name. Set AI_MODEL in .env to a model your server offers.");
  const outputMode = OUTPUT_MODES.find((m) => m === (setting("AI_OUTPUT_MODE").toLowerCase() || "auto"));
  if (!outputMode) return invalid(`AI_OUTPUT_MODE in .env is not valid. Use one of: ${OUTPUT_MODES.join(", ")}.`);
  return { choice, label, apiKey: setting("AI_API_KEY"), baseUrl: url.href.replace(/\/+$/, ""), outputMode };
}

function readCli(provider: CliProvider, shared: Shared, picky = false): CliConfig {
  const info = CLI[provider];
  const { label } = info;
  const binName = `${info.prefix}_BIN`;
  const bin = setting(binName) || provider;
  if (!isBinary(bin)) invalid(`${binName} in .env must be a program name or a full path, such as /opt/tools/${provider} or C:\\Tools\\${provider}.exe, without special characters.`);
  const quotaReserve = provider === "agy" ? Number(setting("AGY_QUOTA_RESERVE") || 0.03) : 0;
  if (!(quotaReserve >= 0 && quotaReserve <= 0.95)) invalid("AGY_QUOTA_RESERVE must be a share from 0 to 0.95, like 0.03. 0 uses all of it.");
  const requireTier = provider === "agy" ? setting("AGY_REQUIRE_TIER") : "";
  if (requireTier.length > MAX_NAME || /\p{Cc}/u.test(requireTier)) invalid(`AGY_REQUIRE_TIER must be a plan name of ${MAX_NAME} characters or less.`);
  return {
    choice: { key: `subscription:${provider}`, mode: "subscription", provider, label, ...readModels(provider, info, shared, picky) },
    cli: { provider, label, bin, quotaReserve, requireTier },
  };
}

/** AI_MODE asks for a subscription and .env names none. Fine for a household that turned one on itself, and for nobody else. */
const NO_SUBSCRIPTION = "AI_MODE is subscription, but no subscription CLI is set up in .env or turned on in Stores & settings. Turn one on there, or set AI_SUB_PROVIDER.";

/**
 * The first one of `mode` is where a household starts. There can be none when that
 * is subscription, see NO_SUBSCRIPTION. `cliShared`: the shared settings that are
 * about the default CLI.
 */
type Settings = { apis: ApiConfig[]; subs: CliConfig[]; mode: AiMode; cliShared: Shared };

/** Everything the settings say, null when they name no provider. Throws a SettingsError. */
function readSettings(): Settings | null {
  const known = <T extends AiProvider>(name: string, asked: string, names: T[]): T => {
    const lower = asked.toLowerCase();
    const provider = Object.hasOwn(ALIASES, lower) ? ALIASES[lower] : lower;
    return names.find((p) => p === provider) ?? invalid(`${name} in .env is not a known provider. Use one of: ${names.join(", ")}.`);
  };
  const one = <T extends AiProvider>(name: string, names: T[]) => (setting(name) ? known(name, setting(name), names) : undefined);
  const many = <T extends AiProvider>(name: string, names: T[]) => listOf(setting(name)).map((asked) => known(name, asked, names));
  const main = one("AI_PROVIDER", PROVIDER_NAMES);
  const sub = one("AI_SUB_PROVIDER", CLI_NAMES);
  if (isCli(main) && sub && sub !== main) {
    invalid("AI_PROVIDER and AI_SUB_PROVIDER in .env name two different CLIs. Keep one of them, and list all you want to offer in AI_SUB_PROVIDERS.");
  }

  // The one named on its own comes first, and so is the default of its kind.
  const cliNames = new Set([...(isCli(main) ? [main] : []), ...(sub ? [sub] : []), ...many("AI_SUB_PROVIDERS", CLI_NAMES)]);
  const httpNames = new Set([...(main && !isCli(main) ? [main] : []), ...many("AI_API_PROVIDERS", HTTP_NAMES)]);
  const mode = setting("AI_MODE").toLowerCase();
  if (mode && mode !== "api" && mode !== "subscription") return invalid("AI_MODE in .env must be api or subscription.");

  // A CLI in AI_PROVIDER means that keys which happen to be set stay unused, and
  // so does asking for a subscription in AI_MODE.
  const found = !main && !httpNames.size ? HTTP_NAMES.filter((p) => setting(HTTP[p].detect)) : [];
  if (mode !== "subscription") {
    // Guessing here could bill the wrong account.
    if (found.length > 1) {
      invalid(`Multiple AI providers are configured (${found.join(", ")}). Set AI_PROVIDER in .env to pick one, or list the ones to offer in AI_API_PROVIDERS.`);
    }
    found.forEach((p) => httpNames.add(p));
  }

  if (mode === "api" && !httpNames.size) invalid("AI_MODE is api, but no API provider is set up in .env.");
  if (!httpNames.size && !cliNames.size && !mode) return null;
  // AI_MODEL and the like are about the default API provider, and AI_SUB_MODEL
  // about the default CLI, which without an API provider goes by both. A key that
  // is set and left unused can still be what AI_MODEL is about.
  const cliShared: Shared = httpNames.size || found.length ? ["AI_SUB_"] : ["AI_SUB_", "AI_"];
  return {
    apis: [...httpNames].map((p, i) => readHttp(p, i === 0 ? ["AI_"] : [])),
    subs: [...cliNames].map((p, i) => readCli(p, i > 0 ? [] : cliShared)),
    cliShared,
    // With both set up and no choice made, the one that does not bill by use.
    mode: (mode as AiMode | "") || (cliNames.size ? "subscription" : "api"),
  };
}

function resolveConfig(): (Settings & { state: "ready" }) | AiNotReady {
  try {
    const settings = readSettings();
    return settings ? { state: "ready", ...settings } : { state: "disabled" };
  } catch (err) {
    if (err instanceof SettingsError) return { state: "invalid", error: err.message };
    throw err;
  }
}

/** What .env sets up, for a household that can add subscriptions of its own. */
export type EnvAi = { state: "invalid"; error: string } | {
  state: "ok";
  choices: AiChoice[];
  /** The key of the one to start with. Missing when .env names nothing, or not the subscription it asks for. */
  start?: string;
  /** Set in the second case: what is wrong unless the household has a subscription on. */
  needsSubscription?: string;
};
export function getEnvAi(): EnvAi {
  const c = resolveConfig();
  if (c.state === "invalid") return c;
  if (c.state === "disabled") return { state: "ok", choices: [] };
  const choices: AiChoice[] = [...c.subs, ...c.apis].map((config) => config.choice);
  const start = choices.find((choice) => choice.mode === c.mode)?.key;
  // Never the API key next to it: .env asks for the other way of paying.
  return start ? { state: "ok", choices, start } : { state: "ok", choices, needsSubscription: NO_SUBSCRIPTION };
}

/**
 * Every API provider, set up or not. `isSet`: .env has its key or address, which
 * itself never leaves this file. `hint`: what to change in .env to have it on offer.
 */
export function getApiSettings(): { key: string; label: string; isSet: boolean; hint: string }[] {
  const leftOutBy = ["AI_API_PROVIDERS", "AI_PROVIDER"].find(setting) ?? "AI_MODE";
  return HTTP_NAMES.map((provider) => {
    const { label, detect } = HTTP[provider];
    const isSet = setting(detect) !== "";
    const hint = isSet
      ? `${detect} is set, but ${leftOutBy} in .env leaves it out. Add ${provider} to AI_API_PROVIDERS to offer it.`
      : `Set ${detect}${provider === "openai-compatible" ? " and AI_MODEL" : ""} in .env`;
    return { key: `api:${provider}`, label, isSet, hint };
  });
}

/** What .env sets up by itself, without a household. */
export function getAiStatus(): AiStatus {
  const env = getEnvAi();
  if (env.state === "invalid") return env;
  if (env.needsSubscription) return { state: "invalid", error: env.needsSubscription };
  const { choices } = env;
  const start = choices.find((c) => c.key === env.start);
  return start ? { state: "ready", ...start, choices } : { state: "disabled" };
}

/**
 * The settings of a CLI, also of one that only a household turned on. As long
 * as .env names no CLI at all, the shared model settings are about that one.
 * `alone`: its choice without them, or null when its own settings only make
 * sense with them. Throws a SettingsError.
 */
function cliConfig(provider: CliProvider): CliConfig & { alone: AiChoice | null } {
  const c = resolveConfig();
  const { subs, cliShared } = c.state === "ready" ? c : { subs: [], cliShared: ["AI_SUB_", "AI_"] as Shared };
  const named = subs.find((s) => s.choice.provider === provider);
  if (named) return { ...named, alone: named.choice };
  if (subs.length || c.state === "invalid") {
    const plain = readCli(provider, []);
    return { ...plain, alone: plain.choice };
  }
  const shared = readCli(provider, cliShared, true);
  try {
    return { ...shared, alone: readCli(provider, []).choice };
  } catch (err) {
    // Such as CODEX_EFFORT=minimal, which only the model in AI_SUB_MODEL takes.
    if (!(err instanceof SettingsError)) throw err;
    return { ...shared, alone: null };
  }
}

/**
 * How a subscription CLI is doing on this server. `note` says why it is not
 * connected, in words fit to show. `alone`: the choice when the shared model
 * settings turn out to be about another CLI, or null when there is none then.
 */
export type Subscription = { provider: CliProvider; label: string; note: string } & (
  | { connected: true; choice: AiChoice; alone: AiChoice | null }
  | { connected: false; choice: null; alone: null }
);

/** Asks each program how it is signed in, never a question. Answers are kept for some seconds unless `refresh` is set. */
export function checkSubscriptions(providers: CliProvider[] = CLI_NAMES, refresh = false): Promise<Subscription[]> {
  return Promise.all(
    providers.map(async (provider): Promise<Subscription> => {
      const { label } = CLI[provider];
      const off = (note: string) => ({ provider, label, note, connected: false as const, choice: null, alone: null });
      try {
        const { cli, choice, alone } = cliConfig(provider);
        const probe = await probeCli(cli, refresh);
        if (probe.connected) {
          const live = (c: AiChoice) => (probe.models ? withLiveModels(c, probe.models) : c);
          return { provider, label, note: "", connected: true, choice: live(choice), alone: alone && live(alone) };
        }
        // Not being installed or signed in is nothing for the log.
        if (["gate", "crashed"].includes(probe.code)) logFailure(provider, probe);
        return off(cliMessage(probe, cli, "").replace(", so nothing was sent", ""));
      } catch (err) {
        if (err instanceof SettingsError) return off(err.message);
        throw err;
      }
    }),
  );
}

/** The choice with the models a program lists itself. A model from .env that is not among them gives way to one that is. */
function withLiveModels(choice: AiChoice, live: LiveModel[]): AiChoice {
  const models = live.map((m): AiModel => ({ ...m, efforts: [], defaultEffort: "", source: "live" }));
  const pick = (asked: string) => (findModel(models, asked) ?? findModel(models, CLI.agy.recipeModel) ?? models[0]).id;
  return { ...choice, models, recipeModel: pick(choice.recipeModel), matcherModel: pick(choice.matcherModel) };
}

/** By its exact id, or by the name it is shown under. */
export const findModel = (models: AiModel[], asked: string | undefined) => models.find((m) => m.id === asked) ?? models.find((m) => m.label === asked);

/** Where to go when AI is off. */
export const AI_SETUP_HINT = "Configure an AI provider in .env (an Anthropic, OpenAI or Gemini key, or a local server such as Ollama), or turn on the agy, claude or codex CLI in Stores & settings,";

// ---------------------------------------------------------------------------
// JSON schema

type JsonSchema = Record<string, unknown>;

// Limits that Claude's structured output refuses, by key or by CLI. Zod still checks them on
// the answer.
const CLAUDE_REFUSES = new Set([
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "maxItems",
]);
const NAMED_SCHEMAS = new Set(["properties", "$defs"]);
const PLAIN_VALUES = new Set(["enum", "const", "default", "examples", "required"]);

/** The Zod schema in the strict form: closed objects with every key required. */
export function toProviderJsonSchema(zodSchema: z.ZodType, provider: AiProvider): Record<string, unknown> {
  const strict = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strict);
    if (typeof node !== "object" || node === null) return node;
    const out: JsonSchema = {};
    for (const [key, value] of Object.entries(node)) {
      if ((provider === "anthropic" || provider === "claude") && CLAUDE_REFUSES.has(key)) continue;
      if (NAMED_SCHEMAS.has(key)) {
        out[key] = Object.fromEntries(Object.entries(value as JsonSchema).map(([name, schema]) => [name, strict(schema)]));
      } else {
        out[key] = PLAIN_VALUES.has(key) ? value : strict(value);
      }
    }
    if (out.type === "object" || out.properties) {
      out.properties ??= {};
      out.additionalProperties = false;
      out.required = Object.keys(out.properties as JsonSchema);
    }
    return out;
  };
  const schema = strict(z.toJSONSchema(zodSchema)) as JsonSchema;
  delete schema.$schema;
  return schema;
}

// ---------------------------------------------------------------------------
// Requests

class ProviderError extends Error {
  /** The server said it does not know the response format we asked for. */
  formatUnsupported = false;
  /** The server refused max_tokens and named max_completion_tokens instead. */
  wantsCompletionTokens = false;
}

/** So that another sentence can follow a provider's message. */
export const endSentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** Provider text on one line, without keys, tokens, addresses and paths of this machine. Links stay. */
function scrub(text: string): string {
  const keys = KEY_SETTINGS.map(setting).filter(Boolean).sort((a, b) => b.length - a.length);
  let out = text;
  for (const key of keys) out = out.replaceAll(key, "[hidden]").replaceAll(encodeURIComponent(key), "[hidden]");
  return out
    .replace(/\bBearer\s+\S+/gi, "[hidden]")
    .replace(/\b(?:sk-|AIza|ya29\.)[\w*.-]+/g, "[hidden]")
    .replace(/(?<![a-z\d])eyJ[\w-]+\.[\w-]+\.[\w-]*/gi, "[hidden]") // a JWT, also right after "token="
    .replace(/[^\s@<>"']{1,64}@[^\s@<>"']{1,255}/g, "[hidden]") // an address
    .replace(/\bfile:\/\/[^\s"'`<>,;]+/gi, "[hidden]")
    .replace(/(?:\b[a-z]:|\\)\\(?:[^\\/\r\n"'<>|:*?]+\\)*[^\s\\/"'<>|:*?]*/gi, "[hidden]") // C:\Some One\file or \\server\share
    .replace(/(?<![\w./-])(?:\/[^\s/"'`<>|:;,()[\]{}]+){2,}\/?/g, "[hidden]") // /some/file, but not the end of https://host/some/page
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
}
/** Short enough to show as well. */
const safeText = (text: string) => scrub(text).slice(0, 200);

type ErrorBody = { error?: string | { message?: unknown; param?: unknown; code?: unknown }; message?: unknown };

/** The error message fields of a reply, or "" when it has none. Never the raw body. */
function upstreamError(json: unknown): { message: string; about: string } {
  const body = ((Array.isArray(json) ? json[0] : json) ?? {}) as ErrorBody;
  const e = typeof body.error === "object" && body.error !== null ? body.error : { message: body.error ?? body.message };
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  return { message: text(e.message), about: [e.message, e.param, e.code].map(text).join(" ") };
}

// Both halves must match, so a bad model or a too long prompt is not mistaken
// for a server without this response format.
const NAMES_FORMAT = /response[ _]format|json_schema|json_object/i;
const SAYS_UNSUPPORTED =
  /unsupported|(?:not|n't) (?:currently )?support|unavailable|not (?:available|allowed|permitted|implemented)|unknown|unrecogni[sz]ed|unexpected|extra inputs|must be (?:one of|'|")|should be '/i;

/** Servers for newer models take max_completion_tokens only, and say so. */
const wantsCompletionTokens = (about: string) =>
  /\bmax_tokens\b/i.test(about) && /\bmax_completion_tokens\b/i.test(about) && (SAYS_UNSUPPORTED.test(about) || /invalid/i.test(about));

/** `effort`: blank when nothing is to be said about it. */
type Call = { config: ApiConfig; model: string; effort: string; name: string; system: string; user: string; schema: JsonSchema; maxTokens: number; send: Send };
type Send = (url: string, headers: Record<string, string>, body: unknown) => Promise<unknown>;

/** One POST, bound to the deadline of the whole operation. */
function sender(config: ApiConfig, timeoutMs: number, fetchImpl: typeof fetch): Send {
  const { label } = config;
  const deadline = performance.now() + timeoutMs;
  const timedOut = () => new ProviderError(`${label} did not answer within ${Math.round(timeoutMs / 1000)} seconds. Try again.`);

  return async (url, headers, body) => {
    const remainingMs = Math.ceil(deadline - performance.now());
    if (remainingMs <= 0) throw timedOut();
    let res: Response, text: string;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
        // Following a redirect could hand the API key to another host.
        redirect: "error",
        signal: AbortSignal.timeout(remainingMs),
      });
      text = await res.text();
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") throw timedOut();
      // Only the cause: the message of a refused header quotes the key.
      const cause = (err as { cause?: { code?: string; message?: string } } | null)?.cause;
      const why = safeText(String(cause?.code ?? cause?.message ?? ""));
      throw new ProviderError(`Could not reach ${label}${why ? ` (${why})` : ""}.`);
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const { message, about } = upstreamError(json);
    // Some gateways report a failure with status 200.
    if (!res.ok || (json as ErrorBody | null | undefined)?.error) {
      const hint = config.baseUrl && res.status === 404 ? "Check AI_BASE_URL, including its API prefix such as /v1." : "";
      const said = safeText(message);
      const detail = said && hint ? `${endSentence(said)} ${hint}` : said || hint;
      const error = new ProviderError(`${label} returned an error (HTTP ${res.status})${detail ? `: ${detail}` : "."}`);
      error.formatUnsupported = res.status === 400 && NAMES_FORMAT.test(about) && SAYS_UNSUPPORTED.test(about);
      error.wantsCompletionTokens = res.status === 400 && wantsCompletionTokens(about);
      throw error;
    }
    if (typeof json !== "object" || json === null) throw new ProviderError(`${label} sent a reply that is not JSON.`);
    return json;
  };
}

const refused = (label: string) => new ProviderError(`${label} declined to answer this request.`);
const truncated = (label: string) =>
  new ProviderError(`${label} ran out of room before finishing its answer. Try again, or use a different model.`);

// ---------------------------------------------------------------------------
// Adapters: each sends one request in its provider's shape and returns the text
// of the answer.

async function askAnthropic({ config, model, effort, system, user, schema, maxTokens, send }: Call): Promise<string> {
  const reply = (await send(
    "https://api.anthropic.com/v1/messages",
    { "x-api-key": config.apiKey, "anthropic-version": "2023-06-01" },
    {
      model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: "user", content: user }],
      output_config: { format: { type: "json_schema", schema }, ...(effort && { effort }) },
    },
  )) as { stop_reason?: string; content?: { type?: string; text?: string }[] };
  if (reply.stop_reason === "refusal") throw refused(config.label);
  if (reply.stop_reason === "max_tokens") throw truncated(config.label);
  return (reply.content ?? []).map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("");
}

type ChatReply = {
  choices?: {
    finish_reason?: string;
    message?: { refusal?: string | null; content?: string | { type?: string; text?: string }[] | null };
  }[];
};

/** The answer of a chat/completions reply, shared by OpenAI and compatible servers. */
function readChat(label: string, reply: ChatReply): string {
  const choice = reply.choices?.[0];
  const content = choice?.message?.content ?? "";
  if (choice?.message?.refusal || choice?.finish_reason === "content_filter") throw refused(label);
  if (choice?.finish_reason === "length") throw truncated(label);
  if (typeof content === "string") return content;
  if (content.some((p) => p.type === "refusal")) throw refused(label);
  return content.map((p) => p.text ?? "").join("");
}

const chatMessages = (system: string, user: string) => [{ role: "system", content: system }, { role: "user", content: user }];
const strictFormat = (name: string, schema: JsonSchema) => ({ type: "json_schema", json_schema: { name, strict: true, schema } });

async function askOpenAi({ config, model, effort, name, system, user, schema, maxTokens, send }: Call): Promise<string> {
  const reply = await send(
    "https://api.openai.com/v1/chat/completions",
    { Authorization: `Bearer ${config.apiKey}` },
    {
      model,
      max_completion_tokens: maxTokens,
      ...(effort && { reasoning_effort: effort }),
      messages: chatMessages(system, user),
      response_format: strictFormat(name, schema),
    },
  );
  return readChat(config.label, reply as ChatReply);
}

const GEMINI_REFUSALS = ["SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII"];

async function askGemini({ config, model, effort, system, user, schema, maxTokens, send }: Call): Promise<string> {
  const reply = (await send(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    { "x-goog-api-key": config.apiKey },
    {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
      generationConfig: {
        maxOutputTokens: maxTokens, responseMimeType: "application/json", responseJsonSchema: schema,
        ...(effort && { thinkingConfig: { thinkingLevel: effort } }),
      },
    },
  )) as {
    promptFeedback?: { blockReason?: string };
    candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[];
  };
  const candidate = reply.candidates?.[0];
  if (reply.promptFeedback?.blockReason || GEMINI_REFUSALS.includes(candidate?.finishReason ?? "")) throw refused(config.label);
  if (candidate?.finishReason === "MAX_TOKENS") throw truncated(config.label);
  return (candidate?.content?.parts ?? []).map((p) => (typeof p.text === "string" && !p.thought ? p.text : "")).join("");
}

/** Models that are only asked for JSON like to wrap it in a code fence. */
const withoutFence = (text: string) => text.match(/^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i)?.[1] ?? text;

const MAX_COMPATIBLE_REQUESTS = 3;

async function askCompatible({ config, model, effort, name, system, user, schema, maxTokens, send }: Call): Promise<string> {
  let mode = config.outputMode === "auto" ? "json_schema" : config.outputMode;
  let tokenParam: "max_tokens" | "max_completion_tokens" = "max_tokens";
  const ask = async () => {
    const instructions =
      mode === "json_schema"
        ? ""
        : `\n\nAnswer with one JSON object and nothing else. It must match this JSON schema:\n${JSON.stringify(schema)}`;
    const reply = await send(
      `${config.baseUrl}/chat/completions`,
      // Only AI_API_KEY ever goes here, never another provider's key.
      config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {},
      {
        model,
        [tokenParam]: maxTokens,
        ...(effort && { reasoning_effort: effort }),
        messages: chatMessages(system + instructions, user),
        ...(mode === "json_schema" && { response_format: strictFormat(name, schema) }),
        ...(mode === "json_object" && { response_format: { type: "json_object" } }),
      },
    );
    const text = readChat(config.label, reply as ChatReply);
    return withoutFence(text);
  };

  // Each setting is corrected at most once and then kept, so a refused one is
  // never sent again. All requests share the deadline inside `send`.
  for (let request = 1; ; request++) {
    try {
      return await ask();
    } catch (err) {
      if (!(err instanceof ProviderError)) throw err;
      const mayRetry = request < MAX_COMPATIBLE_REQUESTS;
      if (mayRetry && err.wantsCompletionTokens && tokenParam === "max_tokens") {
        tokenParam = "max_completion_tokens";
      } else if (mayRetry && err.formatUnsupported && config.outputMode === "auto" && mode === "json_schema") {
        mode = "json_object";
      } else {
        if (err.formatUnsupported && config.outputMode === "auto") {
          err.message = `${endSentence(err.message)} Try setting AI_OUTPUT_MODE=prompt in .env.`;
        }
        throw err;
      }
    }
  }
}

const ADAPTERS: Record<HttpProvider, (call: Call) => Promise<string>> = {
  anthropic: askAnthropic,
  openai: askOpenAi,
  gemini: askGemini,
  "openai-compatible": askCompatible,
};

/** `detail` holds no words of the program to begin with, see CliError. Cleaned all the same. */
function logFailure(provider: CliProvider, { code, detail }: { code: string; detail: string }) {
  console.error(`[ai] ${provider}: ${code}${detail && `: ${safeText(detail)}`}`);
}

/** The same for a subscription CLI. It is handed no key, and nothing else is asked when it fails. */
async function askSubscription({ cli }: CliConfig, question: Omit<Parameters<typeof askCli>[0], "cli">): Promise<string> {
  try {
    return withoutFence(await askCli({ cli, ...question }));
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
    logFailure(cli.provider, err);
    throw new ProviderError(cliMessage(err, cli, question.model));
  }
}

/** Thinking is paid out of the same limit as the answer. Asked for on purpose, it gets this much on top. */
const THINKING_TOKENS = 16_000;

/** One question, one answer in the shape of `schema`. Every failure throws a message fit to show. */
export async function generateStructuredJson<T>(opts: {
  /** recipe: writes recipes. matcher: names products and picks the closest one. */
  role: AiRole;
  name: string;
  system: string;
  user: string;
  schema: z.ZodType<T>;
  maxTokens: number;
  /** Who answers: for a household always the one from targetFor, which knows what it turned on. Blank: what .env says for this role. */
  target?: AiTarget;
  /** For the whole operation, a second attempt included. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<T> {
  const config = resolveConfig();
  if (config.state === "invalid") throw new Error(config.error);
  if (config.state === "disabled" && opts.target?.mode !== "subscription") {
    throw new Error("No AI provider is configured. Set one up in .env to use AI features.");
  }

  const { target } = opts;
  const mode = target?.mode ?? (config.state === "ready" ? config.mode : "subscription");
  const { apis, subs } = config.state === "ready" ? config : { apis: [], subs: [] };
  if (!target && mode === "subscription" && !subs.length) throw new Error(NO_SUBSCRIPTION);
  // Never another provider, model or effort than the one asked for: it could bill somebody.
  const chosen =
    !target ? (mode === "api" ? apis[0] : subs[0])
    : mode === "api" ? apis.find((c) => c.choice.provider === target.provider)
    : isCli(target.provider) ? cliConfig(target.provider)
    : undefined;
  const model = target?.model ?? chosen?.choice[`${opts.role}Model`] ?? "";
  const asked = target ? target.effort : chosen?.choice[`${opts.role}Effort`];
  // agy is held to its own list, and it does that itself just before the question.
  // A model the household added is held to the same rules as when it was offered.
  const choice = chosen && target?.custom ? appendCustomApiModels(chosen.choice, [model]) : chosen?.choice;
  const offered = choice?.provider === "agy" ? { efforts: [] } : choice?.models.find((m) => m.id === model);
  if (!chosen || !offered || !(offered.efforts.length ? offered.efforts.some((e) => e === asked) : asked === "")) {
    throw new Error("The AI model or effort asked for is not set up here. Pick another one in Stores & settings.");
  }
  const effort = asked === DEFAULT ? "" : asked!;

  const { label, provider } = chosen.choice;
  // A CLI has to start up and check its sign-in first.
  const { name, system, user, timeoutMs = mode === "subscription" ? 180_000 : 120_000 } = opts;
  const maxTokens = opts.maxTokens + (effort ? THINKING_TOKENS : 0);
  const schema = toProviderJsonSchema(opts.schema, provider);
  const text =
    "cli" in chosen
      ? await askSubscription(chosen, { model, effort, system, user, schema, timeoutMs })
      : await ADAPTERS[chosen.choice.provider]({
          config: chosen, model, effort, name, system, user, schema, maxTokens, send: sender(chosen, timeoutMs, opts.fetchImpl ?? fetch),
        });
  if (!text.trim()) throw new Error(`${label} sent an empty answer. Try again.`);

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${label} sent an answer that is not valid JSON. Try again, or use a different model.`);
  }
  const parsed = opts.schema.safeParse(json);
  if (!parsed.success) {
    const where = safeText(parsed.error.issues[0]?.path.join(".") ?? "");
    throw new Error(`${label} sent an answer in the wrong shape${where ? ` (at ${where})` : ""}. Try again, or use a different model.`);
  }
  return parsed.data;
}
