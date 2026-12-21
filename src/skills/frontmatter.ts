/**
 * SKILL.md frontmatter parsing (SA-86).
 *
 * A deliberately small YAML *subset* — no anchors, tags, nested documents or
 * anything that could construct objects / run code — covering what real
 * (Claude Code / plugin) skills write:
 *
 * - `key: value` plain scalars, `"double"` (JSON escapes) / `'single'` (`''`) quoted;
 * - plain scalars continued on more-indented lines (folded with spaces);
 * - block scalars `>` / `>-` / `>+` (folded) and `|` / `|-` / `|+` (literal);
 * - flow lists `[a, "b", Bash(git add, git commit:*)]` (may span lines);
 * - block lists (`key:` followed by `- item` lines, indented or not);
 * - anything else nested under a key (e.g. a `metadata:` mapping) is kept as
 *   its dedented raw text so unknown fields survive without being interpreted.
 *
 * Commas / spaces inside `(...)`, `[...]`, `{...}` and quotes never split list
 * items: Claude permission expressions such as `Bash(git status:*)` contain both.
 */

export type FrontmatterValue = string | string[];

export interface Frontmatter {
  data: Record<string, FrontmatterValue>;
  body: string;
}

/** Typed view over the frontmatter fields Sangxia understands. */
export interface SkillMetadata {
  /** `allowed-tools` — Claude permission expressions (list, or comma/space separated string). */
  allowedTools?: string[];
  /** `user-invocable` (default true in Claude Code). */
  userInvocable?: boolean;
  /** `disable-model-invocation` — hide from the model-facing catalog. */
  disableModelInvocation?: boolean;
  /** `context` (e.g. `fork`). */
  context?: string;
  /** `argument-hint` shown next to a user-invoked command. */
  argumentHint?: string;
  /** Every other field, preserved verbatim (minus the known ones and name/description). */
  extra: Record<string, FrontmatterValue>;
}

const KEY_LINE = /^([^\s#:-][^:]*?)\s*:\s*(.*)$/;

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function unquote(text: string): string {
  const v = text.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(v);
      if (typeof parsed === "string") return parsed;
    } catch {
      /* fall through: keep the old lenient behaviour */
    }
    return v.slice(1, -1);
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

/**
 * Split on `separator` at nesting depth 0 (outside brackets and quotes).
 * `separator === "space"` splits on runs of whitespace.
 */
export function splitTopLevel(text: string, separator: "," | "space"): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: '"' | "'" | null = null;
  let current = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === '"' && i + 1 < text.length) current += text[++i]!;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      // Only a quote at the start of an item opens a quoted scalar; an
      // apostrophe inside `Bash(echo it's)` is literal.
      if (current.trim() === "") quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth--;
    const isSep = separator === "," ? ch === "," : /\s/.test(ch);
    if (isSep && depth === 0) {
      if (current.trim()) out.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function parseFlowList(text: string): string[] {
  const inner = text.trim().replace(/^\[/, "").replace(/\]$/, "");
  return splitTopLevel(inner, ",").map(unquote).filter((s) => s !== "");
}

/** Bracket balance of a flow-list fragment (outside quotes). */
function bracketDepth(text: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[") depth++;
    else if (ch === "]") depth--;
  }
  return depth;
}

/** Whether the `[` at index 0 is closed by the last character (outside quotes). */
function closesAtEnd(text: string): boolean {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[") depth++;
    else if (ch === "]" && --depth === 0) return i === text.length - 1;
  }
  return false;
}

function blockScalar(style: ">" | "|", collected: string[]): string {
  const nonEmpty = collected.filter((l) => l.trim() !== "");
  if (nonEmpty.length === 0) return "";
  const indent = Math.min(...nonEmpty.map(indentOf));
  const dedented = collected.map((l) => (l.trim() === "" ? "" : l.slice(indent)));
  if (style === "|") return dedented.join("\n").trim();
  let out = "";
  for (const [i, l] of dedented.entries()) {
    if (l === "") {
      out += "\n";
      continue;
    }
    out += (i > 0 && out !== "" && !out.endsWith("\n") ? " " : "") + l;
  }
  return out.trim();
}

function dedent(lines: string[]): string {
  const nonEmpty = lines.filter((l) => l.trim() !== "");
  if (nonEmpty.length === 0) return "";
  const indent = Math.min(...nonEmpty.map(indentOf));
  return lines.map((l) => (l.trim() === "" ? "" : l.slice(indent))).join("\n").trim();
}

/** Split the leading `---` block off a SKILL.md and parse it. */
export function parseFrontmatter(raw: string): Frontmatter {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!m) return { data: {}, body: raw };
  return { data: parseFrontmatterBlock(m[1]!), body: raw.slice(m[0].length) };
}

export function parseFrontmatterBlock(block: string): Record<string, FrontmatterValue> {
  const data: Record<string, FrontmatterValue> = {};
  const lines = block.split(/\r?\n/);

  /** Lines after `i` that belong to the current key (more-indented, or blank). */
  const takeContinuation = (i: number, allowDashAtZero: boolean): string[] => {
    const out: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!;
      if (next.trim() === "" || indentOf(next) > 0) {
        out.push(next);
        continue;
      }
      // YAML allows `key:\n- a\n- b` with the dash at column 0.
      if (allowDashAtZero && /^-(\s|$)/.test(next)) {
        out.push(next);
        continue;
      }
      break;
    }
    // Trailing blank lines belong to nobody.
    while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
    return out;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    // Top-level keys only: indented lines were consumed by their parent key.
    if (indentOf(line) > 0) continue;
    const km = KEY_LINE.exec(line);
    if (!km) continue;
    const key = km[1]!.trim();
    const value = (km[2] ?? "").trim();

    const block = /^([>|])([-+]?)$/.exec(value);
    if (block) {
      const collected = takeContinuation(i, false);
      i += collected.length;
      data[key] = blockScalar(block[1] as ">" | "|", collected);
      continue;
    }

    if (value.startsWith("[")) {
      let text = value;
      let j = i;
      while (bracketDepth(text) > 0 && j + 1 < lines.length) text += ` ${lines[++j]!.trim()}`;
      // Only a single bracketed list is a flow list. `[pr-number] [priority]`
      // (a common argument-hint) is not valid YAML; keep it as a plain string.
      if (closesAtEnd(text)) {
        i = j;
        data[key] = parseFlowList(text);
        continue;
      }
    }

    if (value === "") {
      const collected = takeContinuation(i, true);
      i += collected.length;
      const items = collected.filter((l) => l.trim() !== "");
      if (items.length === 0) {
        data[key] = "";
      } else if (items.every((l) => /^-(\s|$)/.test(l.trim()))) {
        data[key] = items.map((l) => unquote(l.trim().replace(/^-\s*/, ""))).filter((s) => s !== "");
      } else if (/^[^\s#:-][^:]*:(\s|$)/.test(items[0]!.trim())) {
        // Nested mapping: keep as raw text, never interpret.
        data[key] = dedent(collected);
      } else {
        data[key] = items.map((l) => l.trim()).join(" ");
      }
      continue;
    }

    if (value.startsWith('"') || value.startsWith("'")) {
      data[key] = unquote(value);
      continue;
    }

    // Plain scalar, possibly folded over more-indented continuation lines.
    const collected = takeContinuation(i, false);
    i += collected.length;
    const rest = collected.filter((l) => l.trim() !== "").map((l) => l.trim());
    data[key] = [value, ...rest].join(" ");
  }
  return data;
}

function asString(value: FrontmatterValue | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value.join(" ") : value;
}

function asBoolean(value: FrontmatterValue | undefined): boolean | undefined {
  const text = asString(value)?.trim().toLowerCase();
  if (text === "true" || text === "yes" || text === "on") return true;
  if (text === "false" || text === "no" || text === "off") return false;
  return undefined;
}

/**
 * `allowed-tools` as a list. A list value is taken item-by-item; a string is
 * split on top-level commas, or — when there are none — on top-level whitespace
 * (`Read Grep Bash(git status:*)`).
 */
function asToolList(value: FrontmatterValue | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value.map((v) => v.trim()).filter(Boolean);
  const byComma = splitTopLevel(value, ",");
  const items = byComma.length > 1 ? byComma : splitTopLevel(value, "space");
  return items.map(unquote).filter(Boolean);
}

const KNOWN_KEYS = new Set([
  "name",
  "description",
  "allowed-tools",
  "user-invocable",
  "disable-model-invocation",
  "context",
  "argument-hint",
]);

export function skillMetadata(data: Record<string, FrontmatterValue>): SkillMetadata {
  const meta: SkillMetadata = { extra: {} };
  const allowedTools = asToolList(data["allowed-tools"]);
  if (allowedTools !== undefined) meta.allowedTools = allowedTools;
  const userInvocable = asBoolean(data["user-invocable"]);
  if (userInvocable !== undefined) meta.userInvocable = userInvocable;
  const disableModelInvocation = asBoolean(data["disable-model-invocation"]);
  if (disableModelInvocation !== undefined) meta.disableModelInvocation = disableModelInvocation;
  const context = asString(data.context)?.trim();
  if (context) meta.context = context;
  // `argument-hint: [issue-id]` is a one-item YAML list; show it the way it was written.
  const hint = data["argument-hint"];
  const argumentHint = (Array.isArray(hint) ? `[${hint.join(", ")}]` : hint)?.trim();
  if (argumentHint) meta.argumentHint = argumentHint;
  for (const [key, value] of Object.entries(data)) {
    if (!KNOWN_KEYS.has(key)) meta.extra[key] = value;
  }
  return meta;
}
