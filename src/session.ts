import type { McpServer } from "@agentclientprotocol/sdk";
import { ToolRegistry } from "./harness/tool.js";
import { HookRegistry } from "./hooks/index.js";
import type { ChatMessage } from "./llm/types.js";
import type { McpConnection } from "./mcp/client.js";
import type { Skill } from "./skills/index.js";
import type { SkillActivation, TemporaryGrant } from "./harness/grants.js";
import type { AgentConfig } from "./config.js";

/** Which file/terminal operations the connected client supports. */
export interface ClientCapabilities {
  readTextFile: boolean;
  writeTextFile: boolean;
  terminal: boolean;
}

/** A remembered permission decision for a tool (from "always" choices). */
export type PermissionDecision = "allow" | "reject";
export type PermissionMode = AgentConfig["permissionMode"];

/** Per-conversation state held by the agent. */
export class Session {
  readonly id: string;
  readonly cwd: string;
  readonly mcpServers: McpServer[];
  readonly clientCaps: ClientCapabilities;

  /** ACP session mode controlling whether mutating tools require confirmation. */
  permissionMode: PermissionMode;

  /** ACP-selectable LLM model for this conversation. */
  modelId: string;

  /**
   * Selected reasoning effort for {@link modelId} (`null` = this model exposes
   * no effort selector, so no `reasoning_effort` is sent). Resolved from
   * `provider.efforts` / `provider.models[].efforts` via `modelEfforts()` and
   * re-resolved whenever the model switches.
   */
  effort: string | null = null;

  /** Full LLM conversation history (system + user + assistant + tool). */
  messages: ChatMessage[] = [];

  /**
   * Permission scope key → remembered allow/reject (set by "allow always" /
   * "reject always"). Keys come from `Tool.permissionScope` (e.g.
   * `bash:prefix:npm test`, `write_file:dir:/abs/src`); tools without one are
   * keyed by their bare name.
   */
  readonly permissions = new Map<string, PermissionDecision>();

  /** Set while a prompt turn is running; used to cancel. */
  abort: AbortController | null = null;

  /** Whether the large-history notice was already sent this session (H3①). */
  historyWarned = false;

  /**
   * Tool call ids that actually started in a previous run (from the persisted
   * `tool_started` events). Lets repair distinguish "may have run" from
   * "never ran" — see `sanitizeHistory`.
   */
  startedToolCalls = new Set<string>();

  /**
   * Whether a prompt turn is in flight (H2: one turn per session invariant).
   * Kept separate from {@link abort} so other paths can't mistake "abort is
   * set" for "a turn is running".
   */
  promptInFlight = false;

  /**
   * Settles once the running prompt turn (if any) has fully finished,
   * including its last history writes. Lets a replacing `session/load` wait
   * for the old turn instead of racing it on the same JSONL file (SA-12).
   */
  turnSettled: Promise<void> = Promise.resolve();

  /** Tools for this session = built-ins + `use_skill` + MCP tools. Populated in `newSession`. */
  tools: ToolRegistry = new ToolRegistry([]);

  /** Live MCP connections opened for this session; closed by {@link dispose}. */
  mcpConnections: McpConnection[] = [];

  /** Skills discovered for this session's cwd (name + description + SKILL.md path). */
  skills: Skill[] = [];

  /** Id of the current/last prompt turn (bumped by `beginTurn`, SA-86). */
  turnId = 0;

  /** Sequence for activation / grant ids. */
  grantSeq = 0;

  /** Skills loaded via `use_skill` in the current turn (innermost last). Cleared by `endTurn`. */
  skillActivations: SkillActivation[] = [];

  /**
   * Turn-scoped allows that are *not* remembered decisions (project-init
   * grants, skill `allowed-tools`). Never written to {@link permissions}.
   */
  temporaryGrants: TemporaryGrant[] = [];

  /** Prevent repeatedly asking about project initialization in one session. */
  initializationChecked = false;

  /**
   * Lifecycle hooks for this session: config-level (paths resolved in
   * `loadConfig`) + optional project-level file. `HookRegistry.empty` when
   * hooks are disabled — `has()` is then a constant false, zero overhead.
   */
  hooks: HookRegistry = HookRegistry.empty;

  /**
   * Text injected by the `session_start` hook (`additionalContext`). Read by
   * `systemPrompt()` so *any* rebuild of the system message carries it
   * (newSession, and the rebuild after project initialization).
   */
  hookContext: string[] = [];

  /**
   * Last time an ACP request touched this session or a turn ended (epoch ms).
   * Drives idle eviction (SA-7, `agent.sessionIdleTimeoutMs`).
   */
  lastActivityAt = Date.now();

  /** Iterations of the most recent turn — reported to `turn_end` hooks. */
  turnIterations = 0;

  constructor(
    id: string,
    cwd: string,
    mcpServers: McpServer[],
    clientCaps: ClientCapabilities,
    permissionMode: PermissionMode,
    modelId: string,
  ) {
    this.id = id;
    this.cwd = cwd;
    this.mcpServers = mcpServers;
    this.clientCaps = clientCaps;
    this.permissionMode = permissionMode;
    this.modelId = modelId;
  }

  /** Abort the active turn, then close all MCP connections (best-effort). */
  async dispose(): Promise<void> {
    this.abort?.abort();
    await Promise.all(this.mcpConnections.map((c) => c.close().catch(() => {})));
    this.mcpConnections = [];
  }
}
