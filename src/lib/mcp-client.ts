import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { cleanText } from "@/lib/clean-text";
import { allowedToolNames, MCP_PROTOCOL_VERSION, mcpSecrets, permittedTools, type McpTool } from "@/lib/mcp-server";
import { numberOrNull, storedRecipe } from "@/lib/recipe-json";

// A small MCP client over Streamable HTTP, and what .env says about both ends of
// the bridge to Fit. Nothing here ever puts an address or a token in a message:
// those messages are shown in the app.

const MAX_ANSWER_BYTES = 256 * 1024;
export const READ_TIMEOUT_MS = 8_000;
export const WRITE_TIMEOUT_MS = 12_000;
/** For saying goodbye to a session, which nobody should have to wait for. */
const END_TIMEOUT_MS = 1_000;

/** `name` is how messages call the other side. */
export type McpPeer = { name: string; url: string; token: string };

/** Its message is fit to be shown. */
export class McpClientError extends Error {}

/** What to tell a person about a failed call. */
export const peerErrorText = (err: unknown) => (err instanceof McpClientError ? err.message : "Something went wrong in Pantry.");

// --- Calls ---------------------------------------------------------------

/** The body as it comes in, up to the limit. Leaving the loop early closes the connection. */
async function* bodyOf(res: Response, name: string) {
  const reader = res.body?.getReader();
  if (!reader) return;
  try {
    for (let size = 0; ; ) {
      const { done, value } = await reader.read();
      if (done) return;
      size += value.byteLength;
      if (size > MAX_ANSWER_BYTES) throw new McpClientError(`${name} sent more than 256 KiB, so Pantry stopped reading.`);
      yield value;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** The data of each event in an event stream, as soon as the event is complete. */
async function* eventsOf(body: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder();
  let partial = "", data: string[] = [], afterCr = false;
  for await (const chunk of body) {
    let text = decoder.decode(chunk, { stream: true });
    if (!text) continue;
    // A line can end in \r\n, and the two can come in different chunks.
    if (afterCr && text.startsWith("\n")) text = text.slice(1);
    afterCr = text.endsWith("\r");
    const lines = text.split(/\r\n|\n|\r/);
    lines[0] = partial + lines[0];
    partial = lines.pop()!;
    for (const line of lines) {
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      else if (line === "" && data.length > 0) {
        yield data.join("\n");
        data = [];
      }
    }
  }
  // The last one, from a server that leaves out the blank line after it.
  if (partial.startsWith("data:")) data.push(partial.slice(5));
  if (data.length > 0) yield data.join("\n");
}

function httpProblem(name: string, status: number): string {
  if (status === 401 || status === 403) return `${name} refused the token.`;
  if (status === 404 || status === 405) return `${name} has no MCP server at that address.`;
  if (status === 503) return `${name} has its MCP server switched off, or is not ready.`;
  return `${name} answered with HTTP ${status}.`;
}

/** The message with this id in a piece of JSON, which may be a batch. */
function messageIn(json: string, id: string): unknown {
  try {
    return [JSON.parse(json)].flat().find((m) => m?.id === id);
  } catch {
    return undefined; // Not JSON. Same as no answer.
  }
}

/** The message with this id. A server may send it as JSON, or in an event stream that it then leaves open. */
async function answerIn(res: Response, name: string, id: string): Promise<unknown> {
  const body = bodyOf(res, name);
  if (/^text\/event-stream/i.test(res.headers.get("content-type") ?? "")) {
    for await (const event of eventsOf(body)) {
      const message = messageIn(event, id);
      if (message) return message;
    }
    return undefined;
  }
  const chunks: Uint8Array[] = [];
  for await (const chunk of body) chunks.push(chunk);
  return messageIn(Buffer.concat(chunks).toString("utf8"), id);
}

const Answer = z.object({
  jsonrpc: z.literal("2.0"),
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});

/** One conversation: its clock, and what the server said when it began. `id`: only from a server that keeps sessions. */
type Session = { peer: McpPeer; timeoutMs: number; signal: AbortSignal; open: boolean; version: string; id: string | null };

/** The server does not know the session any more. It has done nothing with the message. */
class SessionGoneError extends McpClientError {}

const headersOf = ({ peer, version, id }: Session) => ({
  Authorization: `Bearer ${peer.token}`,
  "MCP-Protocol-Version": version,
  ...(id && { "Mcp-Session-Id": id }),
});

/** Sends one message. A request (one with an id) comes back with its result, a notification with {}. */
async function send(session: Session, message: { id?: string; method: string; params?: Record<string, unknown> }) {
  const { peer, timeoutMs, signal } = session;
  const { name, url } = peer;
  let found: unknown;
  try {
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal,
      headers: { ...headersOf(session), "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    });
    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      if (res.status === 404 && session.id) throw new SessionGoneError(`${name} ended the session before it answered.`);
      throw new McpClientError(httpProblem(name, res.status));
    }
    if (message.method === "initialize") session.id = res.headers.get("mcp-session-id");
    if (message.id === undefined) {
      res.body?.cancel().catch(() => {});
      return {};
    }
    found = await answerIn(res, name, message.id);
  } catch (err) {
    if (err instanceof McpClientError) throw err;
    if (signal.aborted) throw new McpClientError(`${name} did not answer within ${timeoutMs / 1000} seconds.`);
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : "";
    throw new McpClientError(/redirect/i.test(cause) ? `${name} sent Pantry on to another address, which it does not follow.` : `${name} could not be reached.`);
  }

  const answer = Answer.safeParse(found).data;
  if (answer?.error) throw new McpClientError(`${name} said no: ${theirWords(peer, answer.error.message)}`);
  if (!answer?.result) throw new McpClientError(`${name} did not send a valid MCP answer.`);
  return answer.result;
}

/** What MCP wants before anything else: initialize, and a word that it worked. */
async function initialize(session: Session) {
  const { protocolVersion } = await send(session, {
    id: randomUUID(),
    method: "initialize",
    params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "pantry", version: "1.0.0" } },
  });
  // The one before is the same for the little that is used here.
  if (protocolVersion !== MCP_PROTOCOL_VERSION && protocolVersion !== "2024-11-05") throw new McpClientError(`${session.peer.name} speaks a version of MCP that Pantry does not know.`);
  session.version = protocolVersion;
  await send(session, { method: "notifications/initialized" });
  session.open = true;
}

/** One request in a session, which is opened first when it is not. One that has expired is opened once more. */
async function request(session: Session, method: string, params?: Record<string, unknown>) {
  const attempt = async () => {
    if (!session.open) await initialize(session);
    return send(session, { id: randomUUID(), method, ...(params && { params }) });
  };
  try {
    return await attempt();
  } catch (err) {
    if (!(err instanceof SessionGoneError)) throw err;
    Object.assign(session, { open: false, version: MCP_PROTOCOL_VERSION, id: null });
    return attempt();
  }
}

/** Tells a server that keeps sessions that this one is over. Whatever comes of it, the result stands. */
async function endSession(session: Session) {
  try {
    const res = await fetch(session.peer.url, {
      method: "DELETE", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(END_TIMEOUT_MS), headers: headersOf(session),
    });
    res.body?.cancel().catch(() => {});
  } catch {
    // It will expire there by itself.
  }
}

/** Runs `fn` in a session of its own. One clock counts for all that it sends, bodies included. */
async function withSession<T>(peer: McpPeer, timeoutMs: number, fn: (session: Session) => Promise<T>): Promise<T> {
  const session: Session = { peer, timeoutMs, signal: AbortSignal.timeout(timeoutMs), open: false, version: MCP_PROTOCOL_VERSION, id: null };
  try {
    return await fn(session);
  } catch (err) {
    // Gone is gone: there is nothing left to end.
    if (err instanceof SessionGoneError) session.id = null;
    throw err;
  } finally {
    if (session.id) await endSession(session);
  }
}

/**
 * What a message may not repeat: the token, and the address whole and in parts.
 * Cleaned the way the message is, or a value with two spaces in it would never be found. Longest first.
 */
function privateParts({ name, url, token }: McpPeer): string[] {
  const { href, origin, host, hostname, pathname, search, searchParams } = new URL(url);
  const rawValues = search.slice(1).split("&").map((pair) => pair.slice(pair.indexOf("=") + 1));
  // An IPv6 address also without its brackets.
  const parts = [token, url, href, origin, host, hostname, hostname.replace(/^\[|\]$/g, ""), pathname + search, pathname, ...searchParams.values(), ...rawValues];
  return [...new Set(parts.map((p) => cleanText(p)))]
    // A machine called "fit" is no secret: messages say "Fit" anyway.
    .filter((p) => p && p !== "/" && p.toLowerCase() !== name.toLowerCase())
    .sort((a, b) => b.length - a.length);
}

/** Text from the other side, short and without our own settings in it. */
function theirWords(peer: McpPeer, text: string): string {
  // One character stands in until the end, so that a short part cannot match in "[hidden]".
  const HIDDEN = "\uE000";
  // Cleaned first: an invisible character inside a token would keep it from being found.
  let said = cleanText(text);
  for (const part of privateParts(peer)) said = said.replace(new RegExp(part.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&"), "gi"), HIDDEN);
  // Whatever else looks like a key.
  said = said.replace(/\S{20,}/g, (word) => (/\d/.test(word) ? HIDDEN : word));
  return cleanText(said.replace(new RegExp(`${HIDDEN}+`, "g"), "[hidden]"), 200) || "no reason given";
}

export async function pingMcpServer(peer: McpPeer, { timeoutMs = READ_TIMEOUT_MS } = {}): Promise<void> {
  await withSession(peer, timeoutMs, (session) => request(session, "ping"));
}

const ToolResult = z.object({
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).default([]),
});

/** Calls a tool and returns its result as `schema` reads it. Throws McpClientError for everything that can go wrong. */
export const callMcpTool = <S extends z.ZodType>(
  peer: McpPeer,
  toolName: string,
  args: Record<string, unknown>,
  schema: S,
  { timeoutMs = READ_TIMEOUT_MS } = {},
): Promise<z.output<S>> => withSession(peer, timeoutMs, (session) => callTool(session, toolName, args, schema));

async function callTool<S extends z.ZodType>(session: Session, toolName: string, args: Record<string, unknown>, schema: S): Promise<z.output<S>> {
  const { peer } = session;
  const unclear = () => new McpClientError(`${peer.name} sent an answer to ${toolName} that Pantry cannot use.`);
  const result = ToolResult.safeParse(await request(session, "tools/call", { name: toolName, arguments: args }));
  if (!result.success) throw unclear();
  const { isError, structuredContent, content } = result.data;
  const text = content.find((c) => c.type === "text")?.text ?? "";
  if (isError) throw new McpClientError(`${peer.name} said no: ${theirWords(peer, text)}`);
  let data = structuredContent;
  if (data === undefined) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text; // Plain words. Whether that will do is up to the schema.
    }
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw unclear();
  return parsed.data;
}

// --- Fit -----------------------------------------------------------------

type FitSettings = { state: "unset" } | { state: "invalid"; hint: string } | { state: "configured"; peer: McpPeer };

function readFitSettings(): FitSettings {
  const url = process.env.FIT_MCP_URL?.trim() ?? "";
  const token = process.env.FIT_MCP_TOKEN?.trim() ?? "";
  const invalid = (hint: string) => ({ state: "invalid", hint }) as const;
  if (!url && !token) return { state: "unset" };
  if (!url) return invalid("FIT_MCP_TOKEN is set, but FIT_MCP_URL is not.");
  if (!token) return invalid("FIT_MCP_URL is set, but FIT_MCP_TOKEN is not.");
  if (!URL.canParse(url)) return invalid("FIT_MCP_URL is not a full address. It looks like http://127.0.0.1:3009/api/mcp.");
  const { protocol, username, password } = new URL(url);
  if (protocol !== "http:" && protocol !== "https:") return invalid("FIT_MCP_URL has to start with http:// or https://.");
  if (username || password) return invalid("FIT_MCP_URL has a login in it. Take that out; the token goes in FIT_MCP_TOKEN.");
  if (!/^[\x21-\x7e]+$/.test(token)) return invalid("FIT_MCP_TOKEN has a space or a special character in it, which a token cannot have.");
  return { state: "configured", peer: { name: "Fit", url, token } };
}

/** Whether .env connects Pantry to Fit. Says nothing about whether Fit answers. */
export function fitPeerStatus(): { state: FitSettings["state"]; hint: string } {
  const fit = readFitSettings();
  if (fit.state === "unset") return { state: "unset", hint: "Set FIT_MCP_URL and FIT_MCP_TOKEN in .env to use Fit's targets in recipes." };
  return { state: fit.state, hint: fit.state === "invalid" ? fit.hint : "FIT_MCP_URL and FIT_MCP_TOKEN are set." };
}

/** For calls only. It holds the token, so it must not reach a page. */
export function fitPeer(): McpPeer | null {
  const fit = readFitSettings();
  return fit.state === "configured" ? fit.peer : null;
}

const amount = (max: number) => z.number().min(0).max(max).nullish();
const FitTargets = z.object({
  dailyCalories: amount(20_000),
  dailyProtein: amount(2_000),
  recommendedDinnerKcal: amount(5_000),
  recommendedDinnerProteinG: amount(500),
  dietaryNotes: z.string().nullish(),
  trainingGoal: z.string().nullish(),
});

export const fetchFitTargets = (peer: McpPeer) => callMcpTool(peer, "get_nutrition_targets", {}, FitTargets);

/** A ping and the targets, in one session: whether Fit answers, and with what. */
export const testFit = (peer: McpPeer) =>
  withSession(peer, READ_TIMEOUT_MS, async (session) => {
    await request(session, "ping");
    return callTool(session, "get_nutrition_targets", {}, FitTargets);
  });

/** A whole number within what Fit takes, or nothing. Measured first: rounding would bring in one just outside. */
function whole(n: unknown, max: number, min = 0): number | undefined {
  return typeof n === "number" && Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : undefined;
}

/**
 * A recipe as the arguments of Fit's save_favorite_meal: all that is known of
 * it, and nothing that is not. Null without calories and protein, which Fit needs.
 * `shortened`: some of it was longer than Fit takes.
 */
export function fitMealOf(recipe: { id: number; title: string; recipeJson: unknown }) {
  const data = storedRecipe(recipe.recipeJson);
  const [kcal, protein] = [numberOrNull(data.nutrition?.calories), numberOrNull(data.nutrition?.proteinG)];
  if (kcal === null || protein === null) return null;

  let shortened = false;
  const text = (s: string | undefined, max: number) => {
    const clean = cleanText(s ?? "");
    shortened ||= clean.length > max;
    return cleanText(clean, max);
  };
  const upTo = <T>(max: number, list: T[]) => {
    shortened ||= list.length > max;
    return list.length > 0 ? list.slice(0, max) : undefined;
  };
  const meal = {
    sourceId: `pantry:${recipe.id}`,
    title: text(recipe.title, 120),
    slot: "dinner",
    dishType: text(data.dishType, 60) || undefined,
    servings: whole(data.servings, 20, 1),
    prepMinutes: whole(data.prepMinutes, 600),
    cookMinutes: whole(data.cookMinutes, 600),
    description: text(data.adultAppeal, 800) || text(data.kidAppeal, 800) || text(recipe.title, 800),
    ingredients: upTo(40, (data.ingredients ?? [])
      .map(({ name, quantity, fromInventory }) => ({ name: text(name, 120), quantity: text(quantity, 60), fromInventory }))
      .filter((i) => i.name)),
    stepSections: upTo(8, (data.stepSections ?? []).flatMap(({ title, steps }) => {
      const known = upTo(20, steps.map((s) => text(s, 400)).filter(Boolean));
      return known ? [{ title: text(title, 80) || "Steps", steps: known }] : [];
    })),
    nutritionBasis: "per_serving",
    kcal: Math.round(kcal),
    protein: Math.round(protein),
    carbsG: whole(data.nutrition?.carbsG, 500),
    fatG: whole(data.nutrition?.fatG, 500),
    fiberG: whole(data.nutrition?.fiberG, 500),
    sodiumMg: whole(data.nutrition?.sodiumMg, 10_000),
  };
  return { meal, shortened };
}

// --- Pantry's own server -------------------------------------------------

export type McpServerStatus = {
  state: "unset" | "configured";
  mode: "read-write" | "read-only" | null;
  hint: string;
  /** Something in .env that does not do what it seems to. */
  problem: string | null;
};

/** What .env says about /api/mcp. `tools`: the ones it offers, to check MCP_ALLOWED_TOOLS against. */
export function mcpServerStatus(tools: Pick<McpTool, "name" | "readOnly">[] = []): McpServerStatus {
  const { write, read } = mcpSecrets();
  if (!write && !read) return { state: "unset", mode: null, hint: "Set MCP_SECRET or MCP_READ_SECRET in .env to let another app in.", problem: null };
  const same = write === read;
  const mode = write && !same ? "read-write" : "read-only";
  const open = permittedTools(tools, mode === "read-write" ? "write" : "read").map((t) => t.name);
  const unknown = (allowedToolNames() ?? []).filter((name) => tools.length > 0 && !tools.some((t) => t.name === name));
  const unusable = ([["MCP_SECRET", write], ["MCP_READ_SECRET", read]] as const).find(([, s]) => s && !/^[\x21-\x7e]{32,}$/.test(s))?.[0];
  return {
    state: "configured",
    mode,
    hint: `${mode === "read-write" ? "Reads and writes" : "Reads only"}${mode === "read-write" && read ? ", with a second token that only reads" : ""}.${open.length ? ` Tools: ${open.join(", ")}.` : ""}`,
    problem: same
      ? "MCP_SECRET and MCP_READ_SECRET are the same, so that token only reads."
      : unusable
        ? `${unusable} should be at least 32 letters and digits. Make one with: openssl rand -hex 32`
        : unknown.length
          ? `MCP_ALLOWED_TOOLS names something Pantry does not have: ${unknown.join(", ")}.`
          : tools.length && !open.length
            ? "MCP_ALLOWED_TOOLS leaves no tool that the token may use."
            : null,
  };
}
