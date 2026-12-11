// Minimal offline MCP server over stdio, for smoke tests. Exposes one `echo`
// tool. Uses the already-installed @modelcontextprotocol/sdk — no network.
// `MOCK_MCP_TOOLS` (JSON array of names) replaces it with tools of those names
// that answer `called <name>: <text>` (unit tests for tool naming, SA-78).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "mock", version: "0.0.0" }, { capabilities: { tools: {} } });

const extraTools = process.env.MOCK_MCP_TOOLS ? JSON.parse(process.env.MOCK_MCP_TOOLS) : null;
const inputSchema = {
  type: "object",
  properties: { text: { type: "string", description: "text to echo" } },
  required: ["text"],
};

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: extraTools
    ? extraTools.map((name) => ({ name, description: `Tool ${name}.`, inputSchema }))
    : [{ name: "echo", description: "Echo back the given text.", inputSchema }],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const text = String(req.params.arguments?.text ?? "");
  if (extraTools) return { content: [{ type: "text", text: `called ${req.params.name}: ${text}` }] };
  return { content: [{ type: "text", text: `echo: ${text}` }] };
});

await server.connect(new StdioServerTransport());
