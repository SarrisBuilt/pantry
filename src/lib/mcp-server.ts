import "server-only";
import { z } from "zod";
import { safeEqual } from "@/lib/safe-equal";

// A small MCP server over Streamable HTTP: JSON-RPC 2.0, one message or a batch
// per POST, answered as JSON, with no session and no stream. What it offers is up to the
// route (src/app/api/mcp/route.ts); who may use what is decided here.

export const MCP_PROTOCOL_VERSION = "2025-03-26";
const MAX_BODY_BYTES = 256 * 1024;
const MAX_BATCH = 20;

/** A tool's own "no", in words for the caller. Nothing is said about any other error. */
export class McpToolError extends Error {}

export type McpTool = {
  name: string;
  description: string;
  readOnly: boolean;
  input: z.ZodObject;
  run: (args: never) => Promise<Record<string, unknown>>;
};

/** Ties the arguments of `run` to the tool's own schema. */
export const defineTool = <S extends z.ZodObject>(
  tool: Omit<McpTool, "input" | "run"> & { input: S; run: (args: z.output<S>) => Promise<Record<string, unknown>> },
): McpTool => tool;

export type McpAccess = "read" | "write";

/** MCP_SECRET reads and writes, MCP_READ_SECRET only reads. Blank: no such token. */
export const mcpSecrets = () => ({
  write: process.env.MCP_SECRET?.trim() ?? "",
  read: process.env.MCP_READ_SECRET?.trim() ?? "",
});

/** The names in MCP_ALLOWED_TOOLS, or null when it is blank and sets no limit. */
export function allowedToolNames(): string[] | null {
  const list = process.env.MCP_ALLOWED_TOOLS?.trim();
  return list ? list.split(",").map((name) => name.trim()).filter(Boolean) : null;
}

/** MCP_ALLOWED_TOOLS can only take tools away: a read-only token never writes. */
export function permittedTools<T extends { name: string; readOnly: boolean }>(tools: T[], access: McpAccess): T[] {
  const allowed = allowedToolNames();
  return tools.filter((t) => (access === "write" || t.readOnly) && (!allowed || allowed.includes(t.name)));
}

function accessOf(req: Request): McpAccess | null {
  const token = /^Bearer +(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!token) return null;
  const { write, read } = mcpSecrets();
  // The weaker one first: the same value in both settings only reads.
  if (read && safeEqual(token, read)) return "read";
  return write && safeEqual(token, write) ? "write" : null;
}

/** Only browsers send an Origin. Pantry's own address and this machine may. */
function originAllowed(origin: string | null): boolean {
  if (origin === null) return true;
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  if (url.origin !== origin) return false;
  const app = process.env.APP_URL ?? "";
  if (URL.canParse(app) && new URL(app).origin === origin) return true;
  return ["http:", "https:"].includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/** The whole body, or null as soon as it is over the limit. */
async function readBody(req: Request): Promise<Uint8Array | null> {
  if (Number(req.headers.get("content-length")) > MAX_BODY_BYTES) return null;
  const chunks: Uint8Array[] = [];
  const reader = req.body?.getReader();
  for (let size = 0; reader; ) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

const HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store", "MCP-Protocol-Version": MCP_PROTOCOL_VERSION };
const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(body === null ? null : JSON.stringify(body), { status, headers: { ...HEADERS, ...headers } });

type Id = string | number | null;
/** A JSON-RPC answer, and the HTTP status it has when it goes out on its own. */
type Answer = { status: number; body: { jsonrpc: "2.0"; id: Id } & ({ result: unknown } | { error: { code: number; message: string } }) };
const rpcResult = (id: Id, result: unknown): Answer => ({ status: 200, body: { jsonrpc: "2.0", id, result } });
const rpcError = (status: number, id: Id, code: number, message: string): Answer => ({ status, body: { jsonrpc: "2.0", id, error: { code, message } } });
const replyWith = (answer: Answer | null) => (answer ? reply(answer.status, answer.body) : reply(202, null));
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** There is no stream to open with GET, and no session to end with DELETE. */
export const mcpMethodNotAllowed = () => reply(405, { error: "method not allowed" }, { Allow: "POST" });

export async function handleMcp(req: Request, serverInfo: { name: string; version: string }, tools: McpTool[]): Promise<Response> {
  const secrets = mcpSecrets();
  if (!secrets.write && !secrets.read) return reply(503, { error: "MCP is off: set MCP_SECRET or MCP_READ_SECRET in .env." });
  if (!originAllowed(req.headers.get("origin"))) return reply(403, { error: "forbidden origin" });
  const access = accessOf(req);
  if (!access) return reply(401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
  const mediaType = (req.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/json") return reply(415, { error: "send application/json" });

  let message: unknown;
  try {
    const body = await readBody(req);
    if (!body) return reply(413, { error: "the request is over 256 KiB" });
    message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return replyWith(rpcError(400, null, -32700, "Parse error"));
  }

  const open = permittedTools(tools, access);
  if (!Array.isArray(message)) return replyWith(await answer(message, serverInfo, open));
  if (message.length === 0 || message.length > MAX_BATCH) return replyWith(rpcError(400, null, -32600, `Invalid Request: a batch has 1 to ${MAX_BATCH} messages`));
  const answers: Answer["body"][] = [];
  for (const one of message) {
    // MCP does not allow this one in a batch: what follows would depend on its answer.
    const out = isObject(one) && one.method === "initialize" && "id" in one ? rpcError(400, idOf(one), -32600, "Invalid Request: initialize goes alone") : await answer(one, serverInfo, open);
    if (out) answers.push(out.body);
  }
  return answers.length > 0 ? reply(200, answers) : reply(202, null);
}

/** The id of a message, or null when it has none that can be used. */
function idOf(message: unknown): Id {
  const id = isObject(message) ? message.id : null;
  return typeof id === "string" || (typeof id === "number" && Number.isFinite(id)) ? id : null;
}

/** Answers one message, or null for a notification. `tools`: only those the caller may use. */
async function answer(message: unknown, serverInfo: { name: string; version: string }, tools: McpTool[]): Promise<Answer | null> {
  const id = idOf(message);
  if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") return rpcError(400, id, -32600, "Invalid Request");
  // A notification: nobody waits for an answer, and nothing here acts on one.
  if (!("id" in message)) return null;
  if (id === null) return rpcError(400, null, -32600, "Invalid Request: id must be a string or a number");

  const { method, params = {} } = message;
  if (!isObject(params)) return rpcError(200, id, -32602, "Invalid params");
  switch (method) {
    case "initialize":
      // Whatever version the client opens with, this is the one spoken here. The
      // protocol leaves it to the client to go on with it or not.
      return rpcResult(id, { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo });
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, {
        tools: tools.map(({ name, description, input, readOnly }) => ({
          name, description, inputSchema: z.toJSONSchema(input, { io: "input" }), annotations: { readOnlyHint: readOnly },
        })),
      });
    case "tools/call": {
      if (typeof params.name !== "string") return rpcError(200, id, -32602, "Invalid params: name is missing");
      const tool = tools.find((t) => t.name === params.name);
      // The same for a tool that exists and is not for this token: its name is not given away.
      return tool ? rpcResult(id, await callTool(tool, params.arguments)) : rpcError(200, id, -32602, "Unknown tool.");
    }
    default:
      return rpcError(200, id, -32601, "Method not found");
  }
}

async function callTool(tool: McpTool, args: unknown = {}) {
  const refuse = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
  const parsed = tool.input.safeParse(args);
  if (!parsed.success) {
    const why = parsed.error.issues.slice(0, 5).map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message));
    return refuse(`Invalid arguments. ${why.join("; ")}`);
  }
  try {
    const result = await tool.run(parsed.data as never);
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  } catch (err) {
    if (err instanceof McpToolError) return refuse(err.message);
    // Only the kind of error: its message and stack can hold a database address or a password.
    console.error(`[mcp] tool "${tool.name}" failed (${err instanceof Error ? err.name : "Error"})`);
    return refuse(`${tool.name} failed because of a problem in Pantry.`);
  }
}
