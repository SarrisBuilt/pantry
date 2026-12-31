import { z } from "zod";
import { askCli, cliMessage, ORCHESTRATOR, type CliProvider, type CliSettings } from "./cli-providers.ts";
import { CliError } from "./cli-exec.ts";

// AI access for recipes and cross-store matching; everything else works without
// it. It runs on your own API key (plain fetch, no vendor SDK), on a
// subscription through a CLI you are signed in to, or with both set up side by
// side. This is the only file that reads the AI settings. They are read on
// every call, never cached.

export type AiMode = "api" | "subscription";
type HttpProvider = "anthropic" | "openai" | "gemini" | "openai-compatible";
export type AiProvider = HttpProvider | CliProvider;
type OutputMode = "auto" | "json_schema" | "json_object" | "prompt";

/** One way to reach AI, with the models on offer there. */
export type AiChoice = {
  /** `${mode}:${provider}`, the name it goes by in forms and saved preferences. */
  key: string;
  mode: AiMode;
  provider: AiProvider;
  label: string;
  models: string[];
  recipeModel: string;
  matcherModel: string;
};
/** Who answers one request. Settled before it starts, and never swapped for another one on an error. */
export type AiTarget = Pick<AiChoice, "mode" | "provider"> & { model: string };

type AiNotReady = { state: "disabled" } | { state: "invalid"; error: string };
/** Ready: the choice in use, and every one that is set up, itself included. */
export type AiStatus = AiNotReady | ({ state: "ready"; choices: AiChoice[] } & AiChoice);

/** A choice plus what must stay in this file: the key goes out in a header only. */
type ApiConfig = { choice: AiChoice & { provider: HttpProvider }; label: string; apiKey: string; baseUrl: string; outputMode: OutputMode };
type CliConfig = { choice: AiChoice & { provider: CliProvider }; cli: CliSettings };

// ---------------------------------------------------------------------------
// Settings

type ProviderInfo = { label: string; recipeModel: string; matcherModel: string; models: string[] };

/** `detect`: the setting that says this provider is in use, and that it needs. */
const HTTP: Record<HttpProvider, ProviderInfo & { detect: string }> = {
  anthropic: {
    label: "Anthropic", detect: "ANTHROPIC_API_KEY", recipeModel: "claude-sonnet-4-6", matcherModel: "claude-haiku-4-5",
    models: ["claude-sonnet-4-6", "claude-haiku-4-5", "claude-sonnet-5-5", "claude-opus-5-5"],
  },
  openai: {
    label: "OpenAI", detect: "OPENAI_API_KEY", recipeModel: "gpt-6-luna", matcherModel: "gpt-6-luna",
    models: ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol"],
  },
  gemini: {
    label: "Google Gemini", detect: "GEMINI_API_KEY", recipeModel: "gemini-3.5-flash-lite", matcherModel: "gemini-3.5-flash-lite",
    models: ["gemini-3.5-flash-lite", "gemini-3.8-flash"],
  },
  // No default model: only the person running the server knows what it serves.
  "openai-compatible": { label: "OpenAI-compatible server", detect: "AI_BASE_URL", recipeModel: "", matcherModel: "", models: [] },
};
/** Programs on this machine. Never used because they are installed, only when a setting names them. */
const CLI: Record<CliProvider, ProviderInfo> = {
  agy: {
    label: "Antigravity CLI", recipeModel: "Gemini Helium (High)", matcherModel: "Gemini Helium (High)",
    models: ["Gemini Helium (High)", "Gemini Helium (Medium)", "Gemini Neon (Medium)", "Gemini Neon (High)", "Gemini Carbon (Medium)"],
  },
  claude: { label: "Claude CLI", recipeModel: "sonnet", matcherModel: "sonnet", models: ["sonnet", "opus", "haiku"] },
  codex: { label: "Codex CLI", recipeModel: "gpt-6-astra", matcherModel: "gpt-6-astra", models: ["gpt-6-astra", "gpt-5.6-luna"] },
};
const HTTP_NAMES = Object.keys(HTTP) as HttpProvider[];
const CLI_NAMES = Object.keys(CLI) as CliProvider[];
const PROVIDER_NAMES: AiProvider[] = [...HTTP_NAMES, ...CLI_NAMES];
const ALIASES: Record<string, AiProvider> = {
  compatible: "openai-compatible", local: "openai-compatible", antigravity: "agy", "claude-cli": "claude", "codex-cli": "codex",
};
const OUTPUT_MODES: OutputMode[] = ["auto", "json_schema", "json_object", "prompt"];
const KEY_SETTINGS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "AI_API_KEY"];
const MAX_MODELS = 20;
const MAX_NAME = 120;

const setting = (name: string) => process.env[name]?.trim() ?? "";
const isCli = (p: AiProvider | undefined): p is CliProvider => CLI_NAMES.some((name) => name === p);

/** A setting that cannot be used. The message never repeats the bad value: it could be a key pasted into the wrong line. */
class SettingsError extends Error {}
const invalid = (error: string): never => {
  throw new SettingsError(error);
};

/** A program name to look up in PATH, or a full path. No shell ever sees it, and nothing that would mean something to one is accepted. */
const isBinary = (s: string) =>
  !/[\s\p{Cc}"'`$&|;<>()[\]{}*?!~#%^\\]/u.test(s) && !s.startsWith("-") && (!s.includes("/") || s.startsWith("/"));

/** The models of one choice. `prefix` says which settings are about it; `also` which ones count when those are blank. */
function readModels(provider: AiProvider, info: ProviderInfo, prefix: "AI_" | "AI_SUB_", also?: "AI_") {
  const read = (name: string) => setting(prefix + name) || (also ? setting(also + name) : "");
  const legacy = (name: string) => (provider === "anthropic" ? setting(name) : "");
  const shared = read("MODEL");
  const recipeModel = read("RECIPE_MODEL") || shared || legacy("RECIPE_MODEL") || info.recipeModel;
  const matcherModel = read("MATCHER_MODEL") || shared || legacy("MATCHER_MODEL") || info.matcherModel || recipeModel;
  const extra = read("MODELS").split(",").map((m) => m.trim()).filter(Boolean);

  const named = `${also ?? prefix}MODEL and the other model settings`;
  const configured = [recipeModel, matcherModel, ...extra].filter(Boolean);
  // To a program, a name that starts with a dash would be an option.
  if (configured.some((m) => m.length > MAX_NAME || /\p{Cc}/u.test(m) || (isCli(provider) && m.startsWith("-")))) {
    invalid(`${named} in .env must be model names of ${MAX_NAME} characters or less, and a list is separated by commas.`);
  }
  if (provider === "agy" && configured.some((m) => ORCHESTRATOR.test(m))) {
    invalid(`${named} in .env cannot name an Orchestrator model. Those run several agents with tools.`);
  }
  const models = [...new Set([...configured.slice(0, 2), ...info.models, ...extra])];
  if (models.length > MAX_MODELS) {
    invalid(`${prefix}MODELS in .env makes the list too long. Pantry can offer ${MAX_MODELS} models for a provider, its own included.`);
  }
  return { models, recipeModel, matcherModel };
}

function readHttp(provider: HttpProvider): ApiConfig {
  const info = HTTP[provider];
  const { label, detect } = info;
  const raw = setting(detect);
  if (!raw) invalid(`The AI provider is set to ${provider}, but ${detect} is empty. Set it in .env.`);
  const choice = { key: `api:${provider}`, mode: "api" as const, provider, label, ...readModels(provider, info, "AI_") };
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

function readCli(provider: CliProvider, sideBySide: boolean): CliConfig {
  const info = CLI[provider];
  const { label } = info;
  const binName = `${provider.toUpperCase()}_BIN`;
  const bin = setting(binName) || provider;
  if (!isBinary(bin)) invalid(`${binName} in .env must be a program name or a full path, without spaces or special characters.`);
  const quotaReserve = provider === "agy" ? Number(setting("AGY_QUOTA_RESERVE") || 0.03) : 0;
  if (!(quotaReserve >= 0 && quotaReserve <= 0.95)) invalid("AGY_QUOTA_RESERVE must be a share from 0 to 0.95, like 0.03. 0 uses all of it.");
  const requireTier = provider === "agy" ? setting("AGY_REQUIRE_TIER") : "";
  if (requireTier.length > MAX_NAME || /\p{Cc}/u.test(requireTier)) invalid(`AGY_REQUIRE_TIER must be a plan name of ${MAX_NAME} characters or less.`);
  // Next to an API provider, the AI_ settings are about that one.
  const models = readModels(provider, info, "AI_SUB_", sideBySide ? undefined : "AI_");
  return {
    choice: { key: `subscription:${provider}`, mode: "subscription", provider, label, ...models },
    cli: { provider, label, bin, quotaReserve, requireTier },
  };
}

type Settings = { api?: ApiConfig; subscription?: CliConfig; mode: AiMode };

/** Everything the settings say, null when they name no provider. Throws a SettingsError. */
function readSettings(): Settings | null {
  const oneOf = <T extends AiProvider>(name: string, names: T[]): T | undefined => {
    const asked = setting(name).toLowerCase();
    if (!asked) return undefined;
    const known = Object.hasOwn(ALIASES, asked) ? ALIASES[asked] : asked;
    return names.find((p) => p === known) ?? invalid(`${name} in .env is not a known provider. Use one of: ${names.join(", ")}.`);
  };
  const main = oneOf("AI_PROVIDER", PROVIDER_NAMES);
  const sub = oneOf("AI_SUB_PROVIDER", CLI_NAMES);
  if (isCli(main) && sub && sub !== main) {
    invalid("AI_PROVIDER and AI_SUB_PROVIDER in .env name two different CLIs. Keep one of them, or set AI_PROVIDER to an API provider.");
  }

  // A CLI in AI_PROVIDER means subscription only: whatever keys are set stay unused.
  let http: HttpProvider | undefined;
  if (main && !isCli(main)) http = main;
  else if (!main) {
    const found = HTTP_NAMES.filter((p) => setting(HTTP[p].detect));
    // Guessing here could bill the wrong account.
    if (found.length > 1) invalid(`Multiple AI providers are configured (${found.join(", ")}). Set AI_PROVIDER in .env to pick one.`);
    http = found[0];
  }
  const cli = isCli(main) ? main : sub;

  const mode = setting("AI_MODE").toLowerCase();
  if (mode && mode !== "api" && mode !== "subscription") return invalid("AI_MODE in .env must be api or subscription.");
  if (mode === "api" && !http) invalid("AI_MODE is api, but no API provider is set up in .env.");
  if (mode === "subscription" && !cli) invalid("AI_MODE is subscription, but no subscription CLI is set up in .env. Set AI_SUB_PROVIDER.");
  if (!http && !cli) return null;
  return {
    api: http && readHttp(http),
    subscription: cli && readCli(cli, http !== undefined),
    // With both set up and no choice made, the one that does not bill by use.
    mode: (mode as AiMode | "") || (cli ? "subscription" : "api"),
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

export function getAiStatus(): AiStatus {
  const c = resolveConfig();
  if (c.state !== "ready") return c;
  const choices = [c.subscription, c.api].flatMap((config) => (config ? [config.choice] : []));
  return { state: "ready", ...choices.find((choice) => choice.mode === c.mode)!, choices };
}

export function isAiConfigured(): boolean {
  return getAiStatus().state === "ready";
}

/** Where to go when AI is off. */
export const AI_SETUP_HINT = "Configure an AI provider in .env (an Anthropic, OpenAI or Gemini key, a local server such as Ollama, or the agy, claude or codex CLI)";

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

/** Provider text on one line, with every key and token removed. */
function scrub(text: string): string {
  const keys = KEY_SETTINGS.map(setting).filter(Boolean).sort((a, b) => b.length - a.length);
  let out = text;
  for (const key of keys) out = out.replaceAll(key, "[hidden]").replaceAll(encodeURIComponent(key), "[hidden]");
  return out
    .replace(/\bBearer\s+\S+/gi, "[hidden]")
    .replace(/\b(?:sk-|AIza|ya29\.)[\w*.-]+/g, "[hidden]")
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

type Call = { config: ApiConfig; model: string; name: string; system: string; user: string; schema: JsonSchema; maxTokens: number; send: Send };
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

async function askAnthropic({ config, model, system, user, schema, maxTokens, send }: Call): Promise<string> {
  const reply = (await send(
    "https://api.anthropic.com/v1/messages",
    { "x-api-key": config.apiKey, "anthropic-version": "2023-06-01" },
    {
      model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: "user", content: user }],
      output_config: { format: { type: "json_schema", schema } },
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

async function askOpenAi({ config, model, name, system, user, schema, maxTokens, send }: Call): Promise<string> {
  const reply = await send(
    "https://api.openai.com/v1/chat/completions",
    { Authorization: `Bearer ${config.apiKey}` },
    {
      model,
      max_completion_tokens: maxTokens,
      messages: chatMessages(system, user),
      response_format: strictFormat(name, schema),
    },
  );
  return readChat(config.label, reply as ChatReply);
}

const GEMINI_REFUSALS = ["SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII"];

async function askGemini({ config, model, system, user, schema, maxTokens, send }: Call): Promise<string> {
  const reply = (await send(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    { "x-goog-api-key": config.apiKey },
    {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
      generationConfig: { maxOutputTokens: maxTokens, responseMimeType: "application/json", responseJsonSchema: schema },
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

async function askCompatible({ config, model, name, system, user, schema, maxTokens, send }: Call): Promise<string> {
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

/** The same for a subscription CLI. It is handed no key, and nothing else is asked when it fails. */
async function askSubscription({ cli }: CliConfig, question: Omit<Parameters<typeof askCli>[0], "cli">): Promise<string> {
  try {
    return withoutFence(await askCli({ cli, ...question }));
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
    // Cleaned as a whole before it is cut, so that no half of a token is left.
    // What went wrong stands at the end.
    if (err.detail) console.error(`[ai] ${cli.provider}: ${err.code}:`, scrub(err.detail).slice(-600));
    throw new ProviderError(cliMessage(err.code, cli, question.model));
  }
}

/** One question, one answer in the shape of `schema`. Every failure throws a message fit to show. */
export async function generateStructuredJson<T>(opts: {
  /** recipe: writes recipes. matcher: names products and picks the closest one. */
  role: "recipe" | "matcher";
  name: string;
  system: string;
  user: string;
  schema: z.ZodType<T>;
  maxTokens: number;
  /** Who answers. Blank: what .env says for this role. */
  target?: AiTarget;
  /** For the whole operation, a second attempt included. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<T> {
  const config = resolveConfig();
  if (config.state === "disabled") throw new Error("No AI provider is configured. Set one up in .env to use AI features.");
  if (config.state === "invalid") throw new Error(config.error);

  const mode = opts.target?.mode ?? config.mode;
  const chosen = config[mode];
  const model = opts.target?.model ?? (opts.role === "recipe" ? chosen?.choice.recipeModel : chosen?.choice.matcherModel);
  // Never another provider or model than the one asked for: it could bill somebody.
  if (!chosen || !model || (opts.target && opts.target.provider !== chosen.choice.provider) || !chosen.choice.models.includes(model)) {
    throw new Error("The AI model asked for is not set up here. Pick another one in Stores & settings.");
  }

  const { label, provider } = chosen.choice;
  // A CLI has to start up and check its sign-in first.
  const { name, system, user, maxTokens, timeoutMs = mode === "subscription" ? 180_000 : 120_000 } = opts;
  const schema = toProviderJsonSchema(opts.schema, provider);
  const text =
    "cli" in chosen
      ? await askSubscription(chosen, { model, system, user, schema, timeoutMs })
      : await ADAPTERS[chosen.choice.provider]({
          config: chosen, model, name, system, user, schema, maxTokens, send: sender(chosen, timeoutMs, opts.fetchImpl ?? fetch),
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
