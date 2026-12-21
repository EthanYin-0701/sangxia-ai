import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { commandPrefix } from "../tools/scope.js";

/**
 * Claude permission expressions (SA-87): `Bash(git status:*)`, `Read(./src/**)`,
 * `Edit`, `WebFetch(domain:example.com)`, `Skill(name)`, `mcp__server__tool`,
 * `mcp__server__*` … parsed into rules over **canonical Sangxia tool names**,
 * with a matcher that takes the same inputs as `Tool.permissionScope`
 * (tool name + validated args + session cwd).
 *
 * Consumers: skill `allowed-tools` (SA-79, via the turn-scoped temporary grants
 * of `harness/grants.ts`), plugin settings allow/deny (SA-72). This module is
 * pure: no I/O, no session mutation.
 *
 * Safety rules baked in here:
 * - Unparseable / unsupported expressions fail closed: `compileRule` returns an
 *   error (a visible diagnostic for the caller), never a rule that matches.
 * - Compound shell commands (`;`, `&&`, `|`, redirects, substitutions) only
 *   match an **exact** Bash rule — a prefix or wildcard never covers
 *   `git status; rm -rf x`.
 * - Rule matching does not know about workspace boundaries / `forceAsk`; the
 *   permission gate must not let a rule-based grant answer a `forceAsk` scope
 *   (see `temporaryGrantFor`).
 */

/** How a tool's argument is matched by a rule specifier. */
export type SpecifierKind = "command" | "path" | "domain" | "skill" | "none";

interface ToolMapping {
  /** Canonical Sangxia tools this Claude name covers; `null` = no equivalent (unsupported). */
  tools: readonly string[] | null;
  kind: SpecifierKind;
}

/**
 * Claude tool name → canonical Sangxia tool(s).
 *
 * Mirrors Claude Code's documented grouping: `Read(...)` rules apply to every
 * built-in file-*reading* tool, `Edit(...)` rules to every file-*editing* tool.
 * Argument conversion between Claude-shaped and Sangxia-shaped tool calls is
 * SA-77's job; this table is the single place that decides "same tool".
 */
export const CLAUDE_TOOL_MAP: Readonly<Record<string, ToolMapping>> = {
  Bash: { tools: ["bash"], kind: "command" },
  Read: { tools: ["read_file", "list_dir", "glob", "grep"], kind: "path" },
  Edit: { tools: ["edit_file", "write_file"], kind: "path" },
  MultiEdit: { tools: ["edit_file"], kind: "path" },
  Write: { tools: ["write_file"], kind: "path" },
  Grep: { tools: ["grep"], kind: "path" },
  Glob: { tools: ["glob"], kind: "path" },
  LS: { tools: ["list_dir"], kind: "path" },
  WebFetch: { tools: ["fetch_url"], kind: "domain" },
  Skill: { tools: ["use_skill"], kind: "skill" },
  TodoWrite: { tools: ["update_plan"], kind: "none" },
  AskUserQuestion: { tools: ["ask_user"], kind: "none" },
  // No Sangxia equivalent yet (sub-agents are SA-84; no web search / notebooks).
  Agent: { tools: null, kind: "none" },
  Task: { tools: null, kind: "none" },
  WebSearch: { tools: null, kind: "none" },
  NotebookEdit: { tools: null, kind: "none" },
  NotebookRead: { tools: null, kind: "none" },
};

/** Sangxia built-ins, accepted under their own names too. */
const SANGXIA_TOOLS: Readonly<Record<string, SpecifierKind>> = {
  bash: "command",
  read_file: "path",
  write_file: "path",
  edit_file: "path",
  list_dir: "path",
  glob: "path",
  grep: "path",
  fetch_url: "domain",
  use_skill: "skill",
  update_plan: "none",
  ask_user: "none",
};

export type RuleMatcher =
  | { type: "any" }
  /** Bash: whole command equals `text`. */
  | { type: "exact"; text: string }
  /** Bash `prefix:*` / `prefix *`, Skill `name:*`: equals `text` or starts with `text` + separator. */
  | { type: "prefix"; text: string }
  /** Bash with `*` elsewhere: anchored wildcard. */
  | { type: "wildcard"; re: RegExp }
  /** Path gitignore-style glob, resolved against `base` at match time. */
  | { type: "path"; pattern: string }
  | { type: "domain"; host: string };

export interface PermissionRule {
  /** Expression as written. */
  source: string;
  /** Canonical key: identical for equivalent Claude / Sangxia spellings. */
  key: string;
  /** Canonical tool names (built-ins), or an MCP name / prefix. */
  tools: readonly string[];
  /** For MCP rules: match tool names starting with this prefix. */
  mcpPrefix?: string;
  matcher: RuleMatcher;
}

export type CompileResult = { ok: true; rule: PermissionRule } | { ok: false; error: string };

const MCP_NAME = /^mcp__[A-Za-z0-9_-]+(?:__[A-Za-z0-9_*-]+)?$/;

function fail(source: string, why: string): CompileResult {
  return { ok: false, error: `无法解析权限表达式 "${source}"：${why}` };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Bash specifier → matcher + canonical text. */
function commandMatcher(spec: string): { matcher: RuleMatcher; canonical: string } {
  // Legacy `prefix:*` and the newer `prefix *` (trailing space-star) are the same rule.
  const legacy = /^(.*?):\*$/.exec(spec);
  const trailing = /^(.*\S)\s+\*$/.exec(spec);
  const prefix = (legacy?.[1] ?? trailing?.[1])?.trim();
  if (prefix !== undefined && prefix !== "" && !prefix.includes("*")) {
    return { matcher: { type: "prefix", text: prefix }, canonical: `${prefix}:*` };
  }
  if (spec === "*") return { matcher: { type: "any" }, canonical: "*" };
  if (spec.includes("*")) {
    const re = new RegExp(`^${spec.split("*").map(escapeRegExp).join(".*")}$`, "s");
    return { matcher: { type: "wildcard", re }, canonical: spec };
  }
  return { matcher: { type: "exact", text: spec }, canonical: spec };
}

/**
 * Parse one expression. Accepts Claude names (`Read`, `Bash(...)`), Sangxia
 * names (`read_file`, `bash(...)`), and MCP names (`mcp__s`, `mcp__s__*`,
 * `mcp__s__tool`, plugin form `mcp__plugin_p_s__tool`).
 */
export function compileRule(expression: string): CompileResult {
  const source = expression.trim();
  if (!source) return fail(expression, "空表达式");

  if (source.startsWith("mcp__")) {
    if (source.includes("(")) return fail(source, "MCP 规则不支持括号限定");
    if (!MCP_NAME.test(source)) return fail(source, "MCP 名称应为 mcp__<server>[__<tool>|__*]");
    const parts = source.split("__");
    const tool = parts[2];
    if (tool === undefined || tool === "*") {
      const prefix = `mcp__${parts[1]}__`;
      return { ok: true, rule: { source, key: `${prefix}*`, tools: [], mcpPrefix: prefix, matcher: { type: "any" } } };
    }
    if (tool.includes("*")) return fail(source, "MCP 工具名只支持整体通配 __*");
    return { ok: true, rule: { source, key: source, tools: [source], matcher: { type: "any" } } };
  }

  const m = /^([A-Za-z_][\w-]*)(?:\((.*)\))?$/s.exec(source);
  if (!m) return fail(source, "语法应为 Tool 或 Tool(specifier)");
  const name = m[1]!;
  const rawSpec = m[2]?.trim();
  if (m[2] !== undefined && rawSpec === "") return fail(source, "括号内为空");

  const mapping = CLAUDE_TOOL_MAP[name];
  let tools: readonly string[];
  let kind: SpecifierKind;
  if (mapping) {
    if (mapping.tools === null) return fail(source, `Sangxia 没有与 ${name} 等价的工具（不支持）`);
    tools = mapping.tools;
    kind = mapping.kind;
  } else if (SANGXIA_TOOLS[name] !== undefined) {
    tools = [name];
    kind = SANGXIA_TOOLS[name]!;
  } else {
    return fail(source, `未知工具名 ${name}`);
  }
  const toolKey = tools.join("|");

  if (rawSpec === undefined || rawSpec === "*" || (kind === "path" && rawSpec === "**")) {
    return { ok: true, rule: { source, key: toolKey, tools, matcher: { type: "any" } } };
  }

  switch (kind) {
    case "command": {
      const { matcher, canonical } = commandMatcher(rawSpec);
      return { ok: true, rule: { source, key: `${toolKey}(${canonical})`, tools, matcher } };
    }
    case "path":
      return { ok: true, rule: { source, key: `${toolKey}(${rawSpec})`, tools, matcher: { type: "path", pattern: rawSpec } } };
    case "domain": {
      const d = /^domain:([A-Za-z0-9.-]+)$/i.exec(rawSpec);
      if (!d) return fail(source, "WebFetch 只支持 domain:<host>");
      const host = d[1]!.toLowerCase();
      return { ok: true, rule: { source, key: `${toolKey}(domain:${host})`, tools, matcher: { type: "domain", host } } };
    }
    case "skill": {
      const p = /^(.*?)(?::\*|\s+\*|\*)$/.exec(rawSpec);
      if (p && p[1]!.trim() && !p[1]!.includes("*")) {
        const text = p[1]!.trim();
        return { ok: true, rule: { source, key: `${toolKey}(${text}:*)`, tools, matcher: { type: "prefix", text } } };
      }
      if (rawSpec.includes("*")) return fail(source, "Skill 只支持 name 或 name:* 形式");
      return { ok: true, rule: { source, key: `${toolKey}(${rawSpec})`, tools, matcher: { type: "exact", text: rawSpec } } };
    }
    case "none":
      return fail(source, `${name} 不支持括号限定`);
  }
}

/** Compile many expressions; failures are returned as diagnostics, never as rules. */
export function compileRules(expressions: readonly string[]): { rules: PermissionRule[]; errors: string[] } {
  const rules: PermissionRule[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const expr of expressions) {
    const r = compileRule(expr);
    if (!r.ok) errors.push(r.error);
    else if (!seen.has(r.rule.key)) {
      seen.add(r.rule.key);
      rules.push(r.rule);
    }
  }
  return { rules, errors };
}

/** Shell syntax that chains / redirects / substitutes (same notion as `tools/scope.ts`). */
const COMPOUND = /[;&|<>`\n\r()]|\$\(/;

/** gitignore-flavoured glob → RegExp over a `/`-separated absolute path. */
function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?"; // `**/` = zero or more directories
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += escapeRegExp(ch);
    }
  }
  return new RegExp(`^${re}$`);
}

const toPosix = (p: string) => (sep === "\\" ? p.replace(/\\/g, "/") : p);

/**
 * Does `target` (absolute) match a path specifier?
 *
 * Anchors (Claude semantics): `//abs` → filesystem root, `~/x` → home,
 * `/x` → project root (`projectRoot`), `./x` or `x/y` → `cwd`. A pattern
 * without any `/` (`*.env`, `.env`) matches the basename at any depth under
 * `cwd`. `dir/**` also matches `dir` itself.
 */
export function pathMatches(pattern: string, target: string, cwd: string, projectRoot = cwd): boolean {
  let base: string;
  let rest: string;
  if (pattern.startsWith("//")) {
    base = "/";
    rest = pattern.slice(2);
  } else if (pattern === "~" || pattern.startsWith("~/")) {
    base = homedir();
    rest = pattern.slice(2);
  } else if (pattern.startsWith("/")) {
    base = projectRoot;
    rest = pattern.slice(1);
  } else if (pattern.startsWith("./")) {
    base = cwd;
    rest = pattern.slice(2);
  } else if (!pattern.includes("/")) {
    // Bare name / glob: any depth below cwd.
    base = cwd;
    rest = `**/${pattern}`;
  } else {
    base = cwd;
    rest = pattern;
  }
  const abs = toPosix(resolve(target));
  const root = toPosix(resolve(base));
  // A rule never reaches above its own anchor.
  const rel = relative(resolve(base), resolve(target));
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  const full = rest === "" ? root : `${root.replace(/\/$/, "")}/${rest}`;
  if (globToRegExp(full).test(abs)) return true;
  // `dir/**` covers `dir` itself (list_dir / grep on the directory).
  return full.endsWith("/**") && abs === full.slice(0, -3);
}

/** The invocation a rule is matched against (same inputs as `permissionScope`). */
export interface RuleCall {
  /** Registered tool name (built-in or `mcp__…`). */
  toolName: string;
  /** Validated args. */
  args: Record<string, unknown>;
  /** Session cwd (relative paths in args and in `./` rules resolve against it). */
  cwd: string;
  /** Root for `/x` rules; defaults to `cwd`. */
  projectRoot?: string;
  /** Canonical (realpath) path of the target for path rules, when known. */
  canonicalPath?: string;
  /** Canonical (realpath) cwd for matching canonical targets against canonical anchors. */
  canonicalCwd?: string;
  /** Canonical (realpath) projectRoot for matching canonical targets against canonical anchors. */
  canonicalProjectRoot?: string;
}

function argPath(call: RuleCall): string {
  const p = call.args.path;
  if (typeof p !== "string" || p === "") return call.cwd;
  return isAbsolute(p) ? p : resolve(call.cwd, p);
}

export function ruleMatches(rule: PermissionRule, call: RuleCall): boolean {
  if (rule.mcpPrefix !== undefined) return call.toolName.startsWith(rule.mcpPrefix);
  if (!rule.tools.includes(call.toolName)) return false;
  const m = rule.matcher;
  switch (m.type) {
    case "any":
      return true;
    case "exact":
      if (call.toolName === "use_skill") return String(call.args.name ?? "").trim() === m.text;
      return String(call.args.command ?? "").trim() === m.text;
    case "prefix": {
      if (call.toolName === "use_skill") {
        const name = String(call.args.name ?? "").trim();
        return name === m.text || name.startsWith(`${m.text}:`);
      }
      const command = String(call.args.command ?? "").trim();
      if (COMPOUND.test(command)) return false;
      return command === m.text || command.startsWith(`${m.text} `);
    }
    case "wildcard": {
      const command = String(call.args.command ?? "").trim();
      return !COMPOUND.test(command) && m.re.test(command);
    }
    case "path": {
      const lexical = argPath(call);
      if (!pathMatches(m.pattern, lexical, call.cwd, call.projectRoot)) return false;
      if (call.canonicalPath !== undefined) {
        const canonicalCwd = call.canonicalCwd ?? call.cwd;
        const canonicalProjectRoot = call.canonicalProjectRoot ?? call.projectRoot ?? canonicalCwd;
        if (!pathMatches(m.pattern, call.canonicalPath, canonicalCwd, canonicalProjectRoot)) {
          return false;
        }
      }
      return true;
    }
    case "domain": {
      try {
        return new URL(String(call.args.url ?? "")).hostname.toLowerCase() === m.host;
      } catch {
        return false;
      }
    }
  }
}

/** First rule matching the call, if any. */
export function firstMatchingRule(rules: readonly PermissionRule[], call: RuleCall): PermissionRule | undefined {
  return rules.find((r) => ruleMatches(r, call));
}

/**
 * The Sangxia remembered-permission key a Bash rule corresponds to
 * (`bash:prefix:git status`, `bash:exact:npm test`), when there is one — so a
 * rule and an "always allow/reject" share one canonical key.
 *
 * Only exact rules and two-token prefixes (program + subcommand, e.g. `git status`)
 * round-trip through `commandPrefix`; single-token prefixes (e.g. `rm:*`, `git:*`)
 * return `undefined` because their scope lookup keys depend on the second token.
 */
export function rememberKeyForRule(rule: PermissionRule): string | undefined {
  if (rule.tools.length === 1 && rule.tools[0] === "bash") {
    if (
      rule.matcher.type === "prefix" &&
      rule.matcher.text.includes(" ") &&
      commandPrefix(rule.matcher.text) === rule.matcher.text
    ) {
      return `bash:prefix:${rule.matcher.text}`;
    }
    if (rule.matcher.type === "exact") return `bash:exact:${rule.matcher.text}`;
  }
  return undefined;
}
