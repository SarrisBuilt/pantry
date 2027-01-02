import { PANTRY_TOOLS } from "@/lib/mcp-pantry";
import { handleMcp, mcpMethodNotAllowed } from "@/lib/mcp-server";

export const dynamic = "force-dynamic";

// Pantry as an MCP server, for Fit or any other MCP client. Off until
// MCP_SECRET or MCP_READ_SECRET is set. The middleware lets this one address
// through without a login; the Bearer token is checked in handleMcp.
export const POST = (req: Request) => handleMcp(req, { name: "pantry-mcp", version: "1.0.0" }, PANTRY_TOOLS);
export const GET = mcpMethodNotAllowed;
export const DELETE = mcpMethodNotAllowed;
