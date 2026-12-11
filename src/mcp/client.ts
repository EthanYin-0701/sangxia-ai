import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpServer } from "@agentclientprotocol/sdk";
import type { Tool } from "../harness/tool.js";
import { logger } from "../logger.js";

/**
 * A live connection to one MCP server, plus its tools already adapted to the
 * harness {@link Tool} contract so `runTurn` can dispatch them like any built-in.
 */
export interface McpConnection {
  serverName: string;
  client: Client;
  tools: Tool[];
  close(): Promise<void>;
}

/** ACP passes env/headers as {name,value}[]; the SDK wants a plain record. */
function toRecord(pairs: { name: string; value: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of pairs) out[p.name] = p.value;
  return out;
}

/** Tool names must be `[a-zA-Z0-9_-]`; server/tool names are free-form, so sanitize. */
function sanitize(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * OpenAI-compatible endpoints reject the *whole* request (HTTP 400) if any
 * function name fails `^[a-zA-Z0-9_-]{1,64}$` (SA-78).
 */
export const TOOL_NAME_MAX_LENGTH = 64;
export const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const HASH_LENGTH = 8;

/**
 * The original, unsanitized `mcp__<server>__<tool>` name. Hook matchers also
 * accept this form so a rule written against the real server/tool names keeps
 * matching when the model-visible name had to be sanitized or shortened.
 */
export function originalMcpToolName(serverName: string, toolName: string): string {
  return `mcp__${serverName}__${toolName}`;
}

/**
 * Deterministic model-visible name of one MCP tool (SA-78).
 *
 * `mcp__<server>__<tool>` with both parts sanitized. When that exceeds 64
 * characters, keep the readable prefix and replace the tail with `_` + an
 * 8-hex-digit SHA-256 of the *original* (server, tool) pair, so the result is
 * always ≤ 64, stable across restarts (permission memory and hook rules keyed
 * on it survive), and distinct for distinct long originals. Names that already
 * fit are unchanged, so existing configs keep working.
 *
 * Sanitizing can still map different originals to one name (`a.b` / `a_b`);
 * that is detected by {@link findToolNameCollisions}, never silently resolved.
 */
export function mcpToolName(serverName: string, toolName: string): string {
  const base = `mcp__${sanitize(serverName)}__${sanitize(toolName)}`;
  if (base.length <= TOOL_NAME_MAX_LENGTH) return base;
  const hash = createHash("sha256").update(`${serverName}\u0000${toolName}`).digest("hex").slice(0, HASH_LENGTH);
  return `${base.slice(0, TOOL_NAME_MAX_LENGTH - HASH_LENGTH - 1)}_${hash}`;
}

/** Human-readable origin of a tool for diagnostics. */
export function describeToolOrigin(tool: Tool): string {
  return tool.mcpOrigin ? `MCP '${tool.mcpOrigin.server}' 的工具 '${tool.mcpOrigin.tool}'` : `内置工具 '${tool.name}'`;
}

/**
 * Model-visible names among `tools` that clash with `taken` or with each other
 * (SA-78). Checked on the final (sanitized + shortened) names — a check on the
 * original names would miss `a.b` vs `a_b`. Returns one message per clash.
 */
export function findToolNameCollisions(taken: Iterable<Tool>, tools: Tool[]): string[] {
  const seen = new Map<string, Tool>();
  for (const t of taken) seen.set(t.name, t);
  const errors: string[] = [];
  for (const t of tools) {
    const other = seen.get(t.name);
    if (other) errors.push(`工具名 ${t.name} 冲突：${describeToolOrigin(t)} 与 ${describeToolOrigin(other)} 映射到同一名称`);
    else seen.set(t.name, t);
  }
  return errors;
}

/**
 * Connect to a single MCP server (stdio / streamable-http / sse — the three ACP
 * transports), list its tools, and wrap each as a harness {@link Tool}.
 *
 * The stdio variant of `McpServer` has no `type` discriminant, so we narrow on
 * `"command" in server` first, then on `type` for the network transports. Any
 * other `type` (newer ACP schemas add e.g. `acp`) is rejected explicitly rather
 * than guessed as HTTP; `prepareSession` warns and skips that one server.
 */
export async function connectMcpServer(server: McpServer, timeoutMs: number): Promise<McpConnection> {
  let transport: Transport;
  if ("command" in server) {
    transport = new StdioClientTransport({
      command: server.command,
      args: server.args,
      // Merge over the SDK's safe default env so PATH etc. are inherited.
      env: { ...getDefaultEnvironment(), ...toRecord(server.env) },
    });
  } else if (server.type === "sse") {
    transport = new SSEClientTransport(new URL(server.url), {
      requestInit: { headers: toRecord(server.headers) },
    });
  } else if (server.type === "http") {
    transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: toRecord(server.headers) },
    });
  } else {
    const type = (server as { type?: unknown }).type;
    throw new Error(`不支持的 MCP 传输类型: ${JSON.stringify(type)}（仅支持 stdio / http / sse）`);
  }

  const client = new Client({ name: "sangxia", version: "0.1.0" });
  await client.connect(transport, { timeout: timeoutMs });

  const { tools: mcpTools } = await client.listTools(undefined, { timeout: timeoutMs });
  const tools = mcpTools.map((t) => wrapMcpTool(server.name, client, t));
  // SA-78: a clash inside one server fails that server (prepareSession warns and
  // skips it) instead of one tool silently shadowing another.
  const collisions = findToolNameCollisions([], tools);
  if (collisions.length > 0) {
    await client.close().catch(() => {});
    throw new Error(collisions.join("；"));
  }
  for (const t of tools) {
    const original = originalMcpToolName(server.name, t.mcpOrigin!.tool);
    if (t.name !== original) logger.info(`MCP '${server.name}' 工具 '${t.mcpOrigin!.tool}' 以 ${t.name} 暴露给模型（原名 ${original}）`);
  }
  logger.info(
    `MCP '${server.name}' 已连接，工具 ${tools.length} 个: ${mcpTools.map((t) => t.name).join(", ") || "(无)"}`,
  );

  return {
    serverName: server.name,
    client,
    tools,
    close: () => client.close(),
  };
}

/** A single tool as returned by MCP `tools/list`. */
type McpToolInfo = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

/** Adapt one MCP tool into the harness {@link Tool} contract. */
function wrapMcpTool(serverName: string, client: Client, mcpTool: McpToolInfo): Tool {
  const name = mcpToolName(serverName, mcpTool.name);
  return {
    name,
    // The call below always targets the original tool name; this is the
    // reverse mapping for hooks and diagnostics.
    mcpOrigin: { server: serverName, tool: mcpTool.name },
    description: mcpTool.description ?? `MCP 工具 ${mcpTool.name}（来自 ${serverName}）`,
    kind: "other",
    // External side effects are unknown, so gate every MCP tool by default.
    needsPermission: true,
    parameters: mcpTool.inputSchema,
    title: () => `${serverName}: ${mcpTool.name}`,
    run: async (args, ctx) => {
      const res = await client.callTool(
        { name: mcpTool.name, arguments: (args ?? {}) as Record<string, unknown> },
        undefined,
        { signal: ctx.signal },
      );
      const content = Array.isArray(res.content) ? res.content : [];
      const output = content
        .map((c) => (c.type === "text" ? c.text : `[${c.type} 内容]`))
        .join("\n");
      return { output: output || "(无输出)", isError: Boolean(res.isError) };
    },
  };
}
