import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { cleanText } from "@/lib/clean-text";
import { allowedToolNames, MCP_PROTOCOL_VERSION, mcpSecrets, permittedTools, type McpTool } from "@/lib/mcp-server";

// A small MCP client over Streamable HTTP, and what .env says about both ends of
// the bridge to Fit. Nothing here ever puts an address or a token in a message:
// those messages are shown in the app.

const MAX_ANSWER_BYTES = 256 * 1024;
export const READ_TIMEOUT_MS = 8_000;
export const WRITE_TIMEOUT_MS = 12_000;

/** `name` is how messages call the other side. */
export type McpPeer = { name: string; url: string; token: string };

/** Its message is fit to be shown. */
export class McpClientError extends Error {}

/** What to tell a person about a failed call. */
export const peerErrorText = (err: unknown) => (err instanceof McpClientError ? err.message : "Something went wrong in Pantry.");

// --- Calls ---------------------------------------------------------------

async function readCapped(res: Response, name: string): Promise<string> {
  const chunks: Uint8Array[] = [];
  const reader = res.body?.getReader();
  for (let size = 0; reader; ) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      reader.cancel().catch(() => {});
      throw new McpClientError(`${name} sent more than 256 KiB, so Pantry stopped reading.`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function httpProblem(name: string, status: number): string {
  if (status === 401 || status === 403) return `${name} refused the token.`;
  if (status === 404 || status === 405) return `${name} has no MCP server at that address.`;
  if (status === 503) return `${name} has its MCP server switched off, or is not ready.`;
  return `${name} answered with HTTP ${status}.`;
}

/** The JSON-RPC messages in an answer, which a server may send as JSON or as an event stream. */
function messagesIn(body: string, contentType: string): unknown[] {
  const texts = /^text\/event-stream/i.test(contentType)
    ? body.split(/\r?\n\r?\n/).map((event) => event.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("\n"))
    : [body];
  // flatMap: several answers may come as one batch.
  return texts.filter((t) => t.trim()).flatMap((t) => JSON.parse(t));
}

const Answer = z.object({
  jsonrpc: z.literal("2.0"),
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});

/** One conversation: its clock, and what the server said when it began. */
type Session = { peer: McpPeer; timeoutMs: number; signal: AbortSignal; version: string; id: string | null };

/** Sends one message. A request (one with an id) comes back with its result, a notification with {}. */
async function send(session: Session, message: { id?: string; method: string; params?: Record<string, unknown> }) {
  const { peer, timeoutMs, signal } = session;
  const { name, url, token } = peer;
  let body: string, contentType: string;
  try {
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": session.version,
        ...(session.id && { "Mcp-Session-Id": session.id }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    });
    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      throw new McpClientError(httpProblem(name, res.status));
    }
    session.id ??= res.headers.get("mcp-session-id");
    if (message.id === undefined) {
      res.body?.cancel().catch(() => {});
      return {};
    }
    contentType = res.headers.get("content-type") ?? "";
    body = await readCapped(res, name);
  } catch (err) {
    if (err instanceof McpClientError) throw err;
    if (signal.aborted) throw new McpClientError(`${name} did not answer within ${timeoutMs / 1000} seconds.`);
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : "";
    throw new McpClientError(/redirect/i.test(cause) ? `${name} sent Pantry on to another address, which it does not follow.` : `${name} could not be reached.`);
  }

  let answer: z.infer<typeof Answer> | undefined;
  try {
    answer = Answer.safeParse(messagesIn(body, contentType).find((m) => (m as { id?: unknown } | null)?.id === message.id)).data;
  } catch {
    // Not JSON. Same as no answer.
  }
  if (answer?.error) throw new McpClientError(`${name} said no: ${theirWords(peer, answer.error.message)}`);
  if (!answer?.result) throw new McpClientError(`${name} did not send a valid MCP answer.`);
  return answer.result;
}

/**
 * The whole exchange MCP asks for: initialize, say so, then the one request.
 * A server that keeps sessions names one in its first answer and wants it back
 * with everything after. One clock counts for all of it, bodies included.
 */
async function request(peer: McpPeer, method: string, params: Record<string, unknown> | undefined, timeoutMs: number) {
  const session: Session = { peer, timeoutMs, signal: AbortSignal.timeout(timeoutMs), version: MCP_PROTOCOL_VERSION, id: null };
  const { protocolVersion } = await send(session, {
    id: randomUUID(),
    method: "initialize",
    params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "pantry", version: "1.0.0" } },
  });
  // The one before is the same for the little that is used here.
  if (protocolVersion !== MCP_PROTOCOL_VERSION && protocolVersion !== "2024-11-05") throw new McpClientError(`${peer.name} speaks a version of MCP that Pantry does not know.`);
  session.version = protocolVersion;
  await send(session, { method: "notifications/initialized" });
  return send(session, { id: randomUUID(), method, ...(params && { params }) });
}

/**
 * What a message may not repeat: the token, and the address whole and in parts.
 * Cleaned the way the message is, or a value with two spaces in it would never be found. Longest first.
 */
function privateParts({ url, token }: McpPeer): string[] {
  const { href, origin, host, pathname, search, searchParams } = new URL(url);
  const rawValues = search.slice(1).split("&").map((pair) => pair.slice(pair.indexOf("=") + 1));
  const parts = [token, url, href, origin, pathname + search, pathname, ...searchParams.values(), ...rawValues];
  if (/[.:]/.test(host)) parts.push(host); // A bare name such as "fit" is also just a word.
  return [...new Set(parts.map((p) => cleanText(p)))].filter((p) => p && p !== "/").sort((a, b) => b.length - a.length);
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
  await request(peer, "ping", undefined, timeoutMs);
}

const ToolResult = z.object({
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).default([]),
});

/** Calls a tool and returns its result as `schema` reads it. Throws McpClientError for everything that can go wrong. */
export async function callMcpTool<S extends z.ZodType>(
  peer: McpPeer,
  toolName: string,
  args: Record<string, unknown>,
  schema: S,
  { timeoutMs = READ_TIMEOUT_MS } = {},
): Promise<z.output<S>> {
  const unclear = () => new McpClientError(`${peer.name} sent an answer to ${toolName} that Pantry cannot use.`);
  const result = ToolResult.safeParse(await request(peer, "tools/call", { name: toolName, arguments: args }, timeoutMs));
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
