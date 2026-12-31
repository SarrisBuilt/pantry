import { z } from "zod";

// Bring-your-own-key AI access for recipes and cross-store matching; everything
// else works without it. This is the only file that reads the AI settings or
// talks to a provider. Plain fetch, no vendor SDK. Settings are read on every
// call, never cached.

export type AiProvider = "anthropic" | "openai" | "gemini" | "openai-compatible";
type OutputMode = "auto" | "json_schema" | "json_object" | "prompt";

type AiReady = { state: "ready"; provider: AiProvider; label: string; recipeModel: string; matcherModel: string };
type AiNotReady = { state: "disabled" } | { state: "invalid"; error: string };
export type AiStatus = AiNotReady | AiReady;
/** The status plus what must stay in this file: the key goes out in a header only. */
type AiConfig = AiReady & { apiKey: string; baseUrl: string; outputMode: OutputMode };

// ---------------------------------------------------------------------------
// Settings

/** `detect`: the setting that says this provider is in use, and that it needs. */
const PROVIDERS: Record<AiProvider, { label: string; detect: string; recipeModel: string; matcherModel: string }> = {
  anthropic: { label: "Anthropic", detect: "ANTHROPIC_API_KEY", recipeModel: "claude-sonnet-4-6", matcherModel: "claude-haiku-4-5" },
  openai: { label: "OpenAI", detect: "OPENAI_API_KEY", recipeModel: "gpt-6-luna", matcherModel: "gpt-6-luna" },
  gemini: { label: "Google Gemini", detect: "GEMINI_API_KEY", recipeModel: "gemini-3.5-flash-lite", matcherModel: "gemini-3.5-flash-lite" },
  // No default model: only the person running the server knows what it serves.
  "openai-compatible": { label: "OpenAI-compatible server", detect: "AI_BASE_URL", recipeModel: "", matcherModel: "" },
};
const PROVIDER_NAMES = Object.keys(PROVIDERS) as AiProvider[];
const ALIASES: Record<string, AiProvider> = { compatible: "openai-compatible", local: "openai-compatible" };
const OUTPUT_MODES: OutputMode[] = ["auto", "json_schema", "json_object", "prompt"];
const KEY_SETTINGS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "AI_API_KEY"];

const setting = (name: string) => process.env[name]?.trim() ?? "";
// Never repeats the bad value: it could be a key pasted into the wrong line.
const invalid = (error: string): AiNotReady => ({ state: "invalid", error });

function resolveConfig(): AiConfig | AiNotReady {
  const asked = setting("AI_PROVIDER").toLowerCase();
  let provider: AiProvider;
  if (asked) {
    const known = PROVIDER_NAMES.find((p) => p === asked) ?? (Object.hasOwn(ALIASES, asked) ? ALIASES[asked] : undefined);
    if (!known) return invalid(`AI_PROVIDER in .env is not a known provider. Use one of: ${PROVIDER_NAMES.join(", ")}.`);
    provider = known;
  } else {
    const found = PROVIDER_NAMES.filter((p) => setting(PROVIDERS[p].detect));
    if (found.length === 0) return { state: "disabled" };
    // Guessing here could bill the wrong account.
    if (found.length > 1) {
      return invalid(`Multiple AI providers are configured (${found.join(", ")}). Set AI_PROVIDER in .env to pick one.`);
    }
    provider = found[0];
  }

  const { label, detect, ...defaults } = PROVIDERS[provider];
  if (!setting(detect)) return invalid(`The AI provider is set to ${provider}, but ${detect} is empty. Set it in .env.`);

  const legacy = (name: string) => (provider === "anthropic" ? setting(name) : "");
  const shared = setting("AI_MODEL");
  const recipeModel = setting("AI_RECIPE_MODEL") || shared || legacy("RECIPE_MODEL") || defaults.recipeModel;
  let matcherModel = setting("AI_MATCHER_MODEL") || shared || legacy("MATCHER_MODEL") || defaults.matcherModel;

  let apiKey = setting(detect);
  let baseUrl = "";
  let outputMode: OutputMode = "auto";
  if (provider === "openai-compatible") {
    const raw = setting(detect);
    // On the raw text: a bare trailing ? or # leaves url.search and url.hash
    // empty but stays in url.href.
    if (raw.includes("?") || raw.includes("#")) return invalid("AI_BASE_URL must not contain a ? or # part.");
    const url = URL.canParse(raw) ? new URL(raw) : null;
    if (!url || !["http:", "https:"].includes(url.protocol)) {
      return invalid("AI_BASE_URL must be a full http:// or https:// address, such as http://127.0.0.1:11434/v1.");
    }
    if (url.username || url.password) {
      return invalid("AI_BASE_URL must not contain a username or password. Put the key in AI_API_KEY instead.");
    }
    if (/\/chat\/completions\/*$/i.test(url.pathname)) {
      return invalid("AI_BASE_URL must be only the API base prefix, such as http://127.0.0.1:11434/v1, without /chat/completions at the end.");
    }
    if (!recipeModel) return invalid("AI_BASE_URL needs a model name. Set AI_MODEL in .env to a model your server offers.");
    const mode = OUTPUT_MODES.find((m) => m === (setting("AI_OUTPUT_MODE").toLowerCase() || "auto"));
    if (!mode) return invalid(`AI_OUTPUT_MODE in .env is not valid. Use one of: ${OUTPUT_MODES.join(", ")}.`);
    matcherModel ||= recipeModel;
    apiKey = setting("AI_API_KEY");
    baseUrl = url.href.replace(/\/+$/, "");
    outputMode = mode;
  }
  return { state: "ready", provider, label, recipeModel, matcherModel, apiKey, baseUrl, outputMode };
}

export function getAiStatus(): AiStatus {
  const c = resolveConfig();
  if (c.state !== "ready") return c;
  return { state: c.state, provider: c.provider, label: c.label, recipeModel: c.recipeModel, matcherModel: c.matcherModel };
}

export function isAiConfigured(): boolean {
  return getAiStatus().state === "ready";
}

// ---------------------------------------------------------------------------
// JSON schema

type JsonSchema = Record<string, unknown>;

// Limits that Anthropic's structured output refuses. Zod still checks them on
// the answer.
const ANTHROPIC_REFUSES = new Set([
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
      if (provider === "anthropic" && ANTHROPIC_REFUSES.has(key)) continue;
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

/** Provider text made safe to show: keys removed, one line, short. */
function safeText(text: string): string {
  const keys = KEY_SETTINGS.map(setting).filter(Boolean).sort((a, b) => b.length - a.length);
  let out = text;
  for (const key of keys) out = out.replaceAll(key, "[hidden]").replaceAll(encodeURIComponent(key), "[hidden]");
  return out
    .replace(/\bBearer\s+\S+/gi, "[hidden]")
    .replace(/\b(?:sk-|AIza)[\w*.-]+/g, "[hidden]")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim()
    .slice(0, 200);
}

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

type Call = { config: AiConfig; model: string; name: string; system: string; user: string; schema: JsonSchema; maxTokens: number; send: Send };
type Send = (url: string, headers: Record<string, string>, body: unknown) => Promise<unknown>;

/** One POST, bound to the deadline of the whole operation. */
function sender(config: AiConfig, timeoutMs: number, fetchImpl: typeof fetch): Send {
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
    // Models that are only asked for JSON like to wrap it in a code fence.
    return text.match(/^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i)?.[1] ?? text;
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

const ADAPTERS: Record<AiProvider, (call: Call) => Promise<string>> = {
  anthropic: askAnthropic,
  openai: askOpenAi,
  gemini: askGemini,
  "openai-compatible": askCompatible,
};

/** One question, one answer in the shape of `schema`. Every failure throws a message fit to show. */
export async function generateStructuredJson<T>(opts: {
  /** recipe: writes recipes. matcher: names products and picks the closest one. */
  role: "recipe" | "matcher";
  name: string;
  system: string;
  user: string;
  schema: z.ZodType<T>;
  maxTokens: number;
  /** For the whole operation, a second attempt included. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<T> {
  const config = resolveConfig();
  if (config.state === "disabled") throw new Error("No AI provider is configured. Set one up in .env to use AI features.");
  if (config.state === "invalid") throw new Error(config.error);

  const { label } = config;
  const text = await ADAPTERS[config.provider]({
    config,
    model: opts.role === "recipe" ? config.recipeModel : config.matcherModel,
    name: opts.name,
    system: opts.system,
    user: opts.user,
    schema: toProviderJsonSchema(opts.schema, config.provider),
    maxTokens: opts.maxTokens,
    send: sender(config, opts.timeoutMs ?? 120_000, opts.fetchImpl ?? fetch),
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
