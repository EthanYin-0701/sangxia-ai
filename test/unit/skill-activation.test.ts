import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type { ClientChannel } from "../../src/acp/client-channel.js";
import { SangxiaAgent } from "../../src/agent.js";
import type { Config } from "../../src/config.js";
import {
  beginTurn,
  currentSkillActivation,
  endTurn,
  pushSkillActivation,
  pushTemporaryGrant,
  type SkillActivation,
} from "../../src/harness/grants.js";
import { ensurePermission } from "../../src/harness/permissions.js";
import type { Tool } from "../../src/harness/tool.js";
import type { LLMProvider, StreamChatParams, StreamEvent } from "../../src/llm/types.js";
import { Session } from "../../src/session.js";

// SA-86: skill activations and temporary grants are scoped to one prompt turn,
// and a temporary grant sits between the remembered-reject hard deny and
// remembered allows.

let dir: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "sangxia-activation-"));
  process.env.SANGXIA_SESSION_DIR = join(dir, "sessions");
  const skill = join(dir, "skills", "demo");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: demo\ndescription: d\nallowed-tools: [Read, Bash(git status:*)]\n---\nbody\n");
  // Pre-seed project memory so prompt() does not run the initialization flow.
  writeFileSync(join(dir, "AGENTS.md"), "# t\n");
  mkdirSync(join(dir, ".sangxia"), { recursive: true });
  writeFileSync(join(dir, ".sangxia", "memory.md"), "# m\n");
});
after(() => rmSync(dir, { recursive: true, force: true }));

const newSession = () =>
  new Session("unit-activation", dir, [], { readTextFile: false, writeTextFile: false, terminal: false }, "confirm", "m");

describe("turn-scoped skill activations", () => {
  it("records nesting and clears on endTurn", () => {
    const s = newSession();
    const t1 = beginTurn(s);
    const a = pushSkillActivation(s, "outer");
    const b = pushSkillActivation(s, "inner");
    assert.equal(a.parentId, undefined);
    assert.equal(b.parentId, a.id);
    assert.equal(currentSkillActivation(s)?.skill, "inner");
    endTurn(s, t1);
    assert.deepEqual(s.skillActivations, []);
    const t2 = beginTurn(s);
    assert.ok(t2 > t1);
    assert.equal(pushSkillActivation(s, "next").parentId, undefined, "no parent leaks from the previous turn");
  });
});

describe("ensurePermission with temporary grants", () => {
  const tool = { name: "write_file", kind: "edit", needsPermission: true } as unknown as Tool;
  const scope = { lookup: ["write_file:dir:/p/src", "write_file:dir:/p"], remember: "write_file:dir:/p/src" };
  let asked = 0;
  const conn = {
    requestPermission: async () => {
      asked++;
      return { outcome: { outcome: "selected", optionId: "reject_once" } };
    },
  } as unknown as ClientChannel;

  it("a grant allows without asking and without writing permanent memory", async () => {
    const s = newSession();
    beginTurn(s);
    pushTemporaryGrant(s, { source: "skill:demo", keys: ["write_file:dir:/p"] });
    asked = 0;
    assert.equal(await ensurePermission(conn, s, tool, "t1", "w", {}, undefined, { scope }), "allow");
    assert.equal(asked, 0);
    assert.equal(s.permissions.size, 0);
  });

  it("a remembered reject beats a temporary grant", async () => {
    const s = newSession();
    beginTurn(s);
    s.permissions.set("write_file:dir:/p/src", "reject");
    pushTemporaryGrant(s, { source: "project-init", keys: ["write_file:dir:/p/src"] });
    asked = 0;
    assert.equal(await ensurePermission(conn, s, tool, "t1", "w", {}, undefined, { scope }), "reject");
    assert.equal(asked, 0);
  });

  it("ignoreRemembered (hook ask / forceAsk) also ignores grants", async () => {
    const s = newSession();
    beginTurn(s);
    pushTemporaryGrant(s, { source: "skill:demo", keys: ["write_file:dir:/p"] });
    asked = 0;
    assert.equal(
      await ensurePermission(conn, s, tool, "t1", "w", {}, undefined, { scope, ignoreRemembered: true }),
      "reject",
    );
    assert.equal(asked, 1);
  });

  it("grants do not survive the turn, and release() drops them early", async () => {
    const s = newSession();
    const t = beginTurn(s);
    const { release } = pushTemporaryGrant(s, { source: "a", keys: ["write_file:dir:/p"] });
    release();
    asked = 0;
    await ensurePermission(conn, s, tool, "t1", "w", {}, undefined, { scope });
    assert.equal(asked, 1, "released grant no longer applies");
    pushTemporaryGrant(s, { source: "b", keys: ["write_file:dir:/p"] });
    endTurn(s, t);
    beginTurn(s);
    asked = 0;
    await ensurePermission(conn, s, tool, "t2", "w", {}, undefined, { scope });
    assert.equal(asked, 1, "grant from the previous turn no longer applies");
  });
});

/** Provider: first call loads the `demo` skill, second call ends / throws / hangs. */
function scripted(mode: "stop" | "throw" | "hang", seen: SkillActivation[][], session: () => Session): LLMProvider {
  let step = 0;
  return {
    model: "scripted",
    async *streamChat(params: StreamChatParams): AsyncIterable<StreamEvent> {
      step++;
      if (step === 1) {
        yield { type: "tool-calls", calls: [{ id: "c1", name: "use_skill", arguments: JSON.stringify({ name: "demo" }) }] };
        yield { type: "done", finishReason: "tool_calls" };
        return;
      }
      seen.push([...session().skillActivations]);
      if (mode === "throw") throw new Error("boom");
      if (mode === "hang") {
        await new Promise<void>((resolve) => params.signal.addEventListener("abort", () => resolve(), { once: true }));
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
      yield { type: "text-delta", text: "ok" };
      yield { type: "done", finishReason: "stop" };
    },
  } as LLMProvider;
}

describe("activations are cleared at the end of a real prompt turn", () => {
  const config = {
    provider: { type: "mock", model: "m" },
    agent: {
      maxIterations: 5,
      historyWarningMessages: 400,
      toolTimeoutMs: 300_000,
      sessionIdleTimeoutMs: 60_000,
      permissionMode: "auto",
      systemPrompt: null,
    },
    mcp: { enabled: false, connectTimeoutMs: 15_000 },
    skills: { enabled: true, dirs: ["skills"] },
    hooks: { enabled: false },
  } as unknown as Config;
  const conn = {
    sessionUpdate: async () => {},
    requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
  } as unknown as ClientChannel;

  for (const mode of ["stop", "throw", "hang"] as const) {
    it(`mode=${mode}`, async () => {
      const agent = new SangxiaAgent(conn, config);
      await agent.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
      const { sessionId } = await agent.newSession({ cwd: dir, mcpServers: [] });
      const session = agent.getSession(sessionId)!;
      assert.equal(session.skills[0]?.metadata.allowedTools?.join("|"), "Read|Bash(git status:*)");
      const seen: SkillActivation[][] = [];
      (agent as unknown as { providerFor: () => LLMProvider }).providerFor = () => scripted(mode, seen, () => session);
      const turn = agent.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] });
      if (mode === "hang") {
        while (seen.length === 0) await new Promise((r) => setTimeout(r, 5));
        await agent.cancel({ sessionId });
      }
      await turn.catch(() => undefined);
      assert.equal(seen[0]?.length, 1, "use_skill pushed an activation during the turn");
      assert.equal(seen[0]![0]!.skill, "demo");
      assert.deepEqual(session.skillActivations, [], `activation cleared after ${mode}`);
      assert.deepEqual(session.temporaryGrants, []);
    });
  }
});
