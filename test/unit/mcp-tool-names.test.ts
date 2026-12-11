import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { HookRegistry, hookPayload } from "../../src/hooks/index.js";
import { HOOK_EVENTS } from "../../src/hooks/types.js";
import type { HooksConfig } from "../../src/config.js";
import { ToolRegistry, type Tool, type ToolContext } from "../../src/harness/tool.js";
import {
  connectMcpServer,
  findToolNameCollisions,
  mcpToolName,
  TOOL_NAME_MAX_LENGTH,
  TOOL_NAME_PATTERN,
} from "../../src/mcp/client.js";

const mockServer = fileURLToPath(new URL("../../scripts/mock-mcp-server.mjs", import.meta.url));

function stub(name: string, mcpOrigin?: { server: string; tool: string }): Tool {
  return { name, description: "d", kind: "other", needsPermission: true, parameters: {}, title: () => name, run: async () => ({ output: "" }), ...(mcpOrigin ? { mcpOrigin } : {}) };
}

describe("mcpToolName (SA-78)", () => {
  it("leaves names that already fit unchanged", () => {
    assert.equal(mcpToolName("mock", "echo"), "mcp__mock__echo");
    assert.equal(mcpToolName("my server", "echo"), "mcp__my_server__echo");
  });

  it("sanitizes the tool part too", () => {
    const name = mcpToolName("fs", "files.read/v2");
    assert.equal(name, "mcp__fs__files_read_v2");
    assert.match(name, TOOL_NAME_PATTERN);
  });

  it("shortens over-long names to ≤64 with a readable prefix and a stable hash", () => {
    const server = "plugin_security-internal-agents_youtrack";
    const a = mcpToolName(server, "search_issues_by_custom_query_with_pagination");
    const b = mcpToolName(server, "search_issues_by_custom_query_with_attachments");
    for (const n of [a, b]) {
      assert.ok(n.length <= TOOL_NAME_MAX_LENGTH, `${n} is ${n.length} chars`);
      assert.match(n, TOOL_NAME_PATTERN);
      assert.ok(n.startsWith("mcp__plugin_security-internal-agents_youtrack__"));
    }
    assert.notEqual(a, b, "distinct long originals stay distinct after truncation");
    assert.equal(mcpToolName(server, "search_issues_by_custom_query_with_pagination"), a, "deterministic across calls/restarts");
    assert.equal(a.length, TOOL_NAME_MAX_LENGTH);
    assert.match(a, /_[0-9a-f]{8}$/, "tail is _ + 8 hex digits of the original-name hash");
  });

  it("always matches the OpenAI function-name pattern", () => {
    for (const [s, t] of [["x".repeat(200), "y".repeat(200)], ["中文服务", "工具"], ["a", "b"]] as const) {
      assert.match(mcpToolName(s, t), TOOL_NAME_PATTERN);
    }
  });
});

describe("name collisions after normalization (SA-78)", () => {
  it("are detected on the final names, across servers and against built-ins", () => {
    const first = stub(mcpToolName("a.b", "x"), { server: "a.b", tool: "x" });
    const second = stub(mcpToolName("a_b", "x"), { server: "a_b", tool: "x" });
    assert.equal(first.name, second.name);
    const errors = findToolNameCollisions([stub("read_file"), first], [second]);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /mcp__a_b__x 冲突：MCP 'a_b' 的工具 'x' 与 MCP 'a.b' 的工具 'x'/);
    assert.deepEqual(findToolNameCollisions([stub("read_file")], [stub("mcp__mock__echo")]), []);
  });

  it("ToolRegistry refuses duplicates instead of silently overwriting", () => {
    assert.throws(() => new ToolRegistry([stub("x"), stub("x")]), /工具名重复: x/);
  });
});

describe("connectMcpServer with long / clashing tool names (SA-78)", () => {
  const serverName = "plugin_security-internal-agents_youtrack";
  const longTool = "search_issues_by_custom_query_with_pagination";

  it("exposes a ≤64-char name and still calls the original MCP tool", async () => {
    const conn = await connectMcpServer(
      { name: serverName, command: process.execPath, args: [mockServer], env: [{ name: "MOCK_MCP_TOOLS", value: JSON.stringify([longTool, "ping"]) }] },
      15_000,
    );
    try {
      const names = conn.tools.map((t) => t.name);
      for (const n of names) assert.match(n, TOOL_NAME_PATTERN);
      const tool = conn.tools.find((t) => t.mcpOrigin?.tool === longTool)!;
      assert.equal(tool.name, mcpToolName(serverName, longTool));
      assert.deepEqual(tool.mcpOrigin, { server: serverName, tool: longTool });
      const res = await tool.run({ text: "hi" }, { signal: new AbortController().signal } as ToolContext);
      assert.equal(res.output, `called ${longTool}: hi`, "routed to the original tool name");
    } finally {
      await conn.close();
    }
  });

  it("fails the server with a diagnosable error when two tools sanitize to one name", async () => {
    await assert.rejects(
      connectMcpServer(
        { name: "dup", command: process.execPath, args: [mockServer], env: [{ name: "MOCK_MCP_TOOLS", value: JSON.stringify(["get.item", "get_item"]) }] },
        15_000,
      ),
      /工具名 mcp__dup__get_item 冲突：MCP 'dup' 的工具 'get_item' 与 MCP 'dup' 的工具 'get.item'/,
    );
  });
});

describe("hook matcher sees the original MCP name (SA-78)", () => {
  function registry(matcher: string): HookRegistry {
    const events = Object.fromEntries(HOOK_EVENTS.map((e) => [e, []])) as unknown as HooksConfig["events"];
    events.pre_tool_use = [{ name: "guard", matcher, command: `echo '{"decision":"deny","reason":"blocked"}'` }];
    return new HookRegistry({ enabled: true, timeoutMs: 10_000, onError: "allow", shell: null, projectFile: { enabled: false, path: ".sangxia/hooks.json" }, events }, {});
  }
  const session = { id: "s", cwd: process.cwd(), permissionMode: "confirm", modelId: "m" };
  const payload = (toolName: string, extra: Record<string, unknown> = {}) =>
    hookPayload(session, "pre_tool_use", { tool_name: toolName, tool_input: {}, ...extra });

  it("matches the original mcp__<server>__<tool> when the visible name was sanitized", async () => {
    const out = await registry("^mcp__my\\.server__get\\.item$").run("pre_tool_use", payload("mcp__my_server__get_item", { mcp_server: "my.server", mcp_tool: "get.item" }));
    assert.equal(out.decision, "deny");
  });

  it("still matches the model-visible name", async () => {
    const out = await registry("^mcp__my_server__get_item$").run("pre_tool_use", payload("mcp__my_server__get_item", { mcp_server: "my.server", mcp_tool: "get.item" }));
    assert.equal(out.decision, "deny");
  });

  it("does not match unrelated tools", async () => {
    const out = await registry("^mcp__my\\.server__").run("pre_tool_use", payload("read_file"));
    assert.equal(out.decision, "allow");
  });
});
