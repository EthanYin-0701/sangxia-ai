import type { ToolKind } from "@agentclientprotocol/sdk";
import type { ClientChannel } from "../acp/client-channel.js";
import type { ToolSchema } from "../llm/types.js";
import type { Session } from "../session.js";

/** Runtime context handed to a tool on each invocation. */
export interface ToolContext {
  conn: ClientChannel;
  session: Session;
  signal: AbortSignal;
  /**
   * ID of the ACP tool call being executed (already announced to the client),
   * so a tool that issues its own client request — e.g. `ask_user`'s
   * `session/request_permission` — can attach it to its own tool row.
   */
  toolCallId?: string;
}

/** Raised when the harness-level tool deadline fires (M3). */
export class ToolTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`工具执行超时 (${timeoutMs}ms)`);
    this.name = "ToolTimeoutError";
  }
}

/** Result of running a tool. `output` is fed back to the model and shown to the client. */
export interface ToolResult {
  output: string;
  isError?: boolean;
  /** Optional structured payload surfaced to the client as `rawOutput`. */
  raw?: Record<string, unknown>;
}

/**
 * What a single invocation's permission decision is about (SA-1).
 *
 * "Always allow/reject" used to be remembered per tool name, so one approved
 * `npm test` silently approved every later `bash` call. A scope narrows the
 * memory to e.g. `bash` + command prefix or `write_file` + directory.
 */
export interface PermissionScope {
  /** Memory keys consulted for this call, most specific first. */
  lookup: string[];
  /** Key written when the user picks "always allow / always reject". */
  remember: string;
  /** Human-readable scope shown next to the "always" options. */
  label?: string;
  /**
   * Reason this call must prompt even in `auto` mode and for
   * `needsPermission: false` tools (path outside the workspace, high-risk
   * command). Shown in the permission title.
   */
  forceAsk?: string;
  /** Ignore remembered decisions this once (high-risk commands). */
  ignoreRemembered?: boolean;
}

/**
 * A capability the agent exposes to the LLM as a callable function.
 *
 * `args` is typed as `any` deliberately: it's whatever the model produced,
 * validated by JSON Schema in the harness before permission or execution.
 */
export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly kind: ToolKind;
  /** Whether a `session/request_permission` prompt is required before running. */
  readonly needsPermission: boolean;
  /** JSON Schema for the tool's parameters. */
  readonly parameters: Record<string, unknown>;

  /**
   * For MCP tools: the original server and tool names behind the model-visible
   * `name`, which may be sanitized/shortened (SA-78). Calls are routed to
   * `tool`; hooks see both forms.
   */
  readonly mcpOrigin?: { readonly server: string; readonly tool: string };

  /**
   * Optional default deadline for a single invocation. Unset built-ins fall
   * back to `agent.toolTimeoutMs`; MCP tools are covered by that default.
   */
  readonly timeoutMs?: number;

  /**
   * Per-call deadline (ms) taken from the call's own arguments, for tools whose
   * schema defines that meaning (`bash.timeout`). SA-24: the harness must not
   * read `args.timeout` generically — MCP tools often take seconds there.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  timeoutFromArgs?(args: any): number | undefined;

  /** Human-readable one-line title for a specific invocation (shown in the client). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  title(args: any): string;

  /** File locations this call touches, enabling client "follow-along". */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  locations?(args: any, session: Session): { path: string; line?: number }[];

  /**
   * Fine-grained permission scope for one invocation. Unset = the whole tool
   * is one scope (MCP tools, `use_skill`, …), keyed by `name`.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  permissionScope?(args: any, session: Session): PermissionScope | Promise<PermissionScope>;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run(args: any, ctx: ToolContext): Promise<ToolResult>;
}

export class ToolRegistry {
  readonly #tools = new Map<string, Tool>();

  constructor(tools: Tool[]) {
    for (const t of tools) {
      // SA-78: never let a later tool silently shadow an earlier one.
      if (this.#tools.has(t.name)) throw new Error(`工具名重复: ${t.name}`);
      this.#tools.set(t.name, t);
    }
  }

  get(name: string): Tool | undefined {
    return this.#tools.get(name);
  }

  list(): Tool[] {
    return [...this.#tools.values()];
  }

  /** The tool schemas advertised to the LLM. */
  schemas(): ToolSchema[] {
    return this.list().map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }
}
