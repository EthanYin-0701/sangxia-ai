import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { configHome } from "../config-home.js";
import { logger } from "../logger.js";
import type { Tool } from "../harness/tool.js";
import { pushSkillActivation } from "../harness/grants.js";
import { parseFrontmatter, skillMetadata, type SkillMetadata } from "./frontmatter.js";

export { parseFrontmatter, skillMetadata, type SkillMetadata } from "./frontmatter.js";

/**
 * Lightweight skill layer (progressive disclosure, à la Claude Code Skills).
 *
 * A skill is a directory containing a `SKILL.md` with YAML-ish frontmatter:
 *
 *   ---
 *   name: my-skill
 *   description: One line shown in the catalog so the model knows when to use it.
 *   ---
 *   Full instructions (the body) — only loaded into context when the model
 *   calls `use_skill`.
 *
 * At `newSession` we scan the skill dirs, inject just the name+description
 * catalog into the system prompt, and expose `use_skill` to pull a body on demand.
 */
export interface Skill {
  name: string;
  description: string;
  /** Absolute path to the skill's SKILL.md. */
  path: string;
  /** Typed frontmatter (`allowed-tools`, `user-invocable`, …; unknown fields in `extra`). SA-86. */
  metadata: SkillMetadata;
}

/** `name` / `description` are scalars; a list written there is joined rather than dropped. */
function asText(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join(", ") : (value ?? "");
}

/**
 * Discover skills. Relative `extraDirs` resolve against `cwd`; an empty list
 * falls back to `<cwd>/skills` then `~/.config/sangxia/skills`. Earlier dirs win
 * on name collision, so a project skill shadows a global one of the same name.
 */
export async function discoverSkills(cwd: string, extraDirs: string[]): Promise<Skill[]> {
  const dirs =
    extraDirs.length > 0
      ? extraDirs.map((d) => (isAbsolute(d) ? d : resolve(cwd, d)))
      : [resolve(cwd, "skills"), join(configHome(), "skills")];

  const found = new Map<string, Skill>();
  for (const dir of dirs) {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue; // dir missing → skip
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const skillMd = join(dir, ent.name, "SKILL.md");
      let raw: string;
      try {
        raw = await readFile(skillMd, "utf8");
      } catch {
        continue; // no SKILL.md in this subdir
      }
      const { data } = parseFrontmatter(raw);
      const name = (asText(data.name) || ent.name).trim();
      if (found.has(name)) continue; // earlier dir wins
      found.set(name, {
        name,
        description: asText(data.description).trim(),
        path: skillMd,
        metadata: skillMetadata(data),
      });
    }
  }
  return [...found.values()];
}

/** The catalog block appended to the system prompt (empty string if no skills). */
export function skillCatalogPrompt(skills: Skill[]): string {
  if (skills.length === 0) return "";
  const lines = skills.map((s) => `- ${s.name}: ${s.description || "(无描述)"}`);
  return [
    "",
    "可用技能 (skills)——需要时用 use_skill 工具按名加载其完整说明后再执行:",
    ...lines,
  ].join("\n");
}

/**
 * Loads a skill's full body into the conversation. Reads from the skills the
 * session discovered at `newSession` (stored on `session.skills`).
 */
export const useSkillTool: Tool = {
  name: "use_skill",
  description:
    "加载一个技能(skill)的完整操作说明。可用技能见系统提示里的清单。传入技能名(name)，返回该技能的绝对目录(首行「技能目录: ...」)和详细指南，随后严格按指南执行。",
  kind: "other",
  needsPermission: false,
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "技能名称(见系统提示中的可用技能清单)" },
    },
    required: ["name"],
  },
  title: (a) => `加载技能 ${a?.name ?? ""}`.trim(),
  run: async (a, ctx) => {
    const name = String(a?.name ?? "").trim();
    if (!name) return { output: "Error: 缺少参数 name", isError: true };
    const skill = ctx.session.skills.find((s) => s.name === name);
    if (!skill) {
      const avail = ctx.session.skills.map((s) => s.name).join(", ") || "(无)";
      return { output: `Error: 未找到技能 "${name}"。可用技能: ${avail}`, isError: true };
    }
    try {
      const { body } = parseFrontmatter(await readFile(skill.path, "utf8"));
      // SA-86: record "skill X is active in this turn" (cleared when the turn ends,
      // is cancelled or fails). Nested loads point at the innermost active skill.
      const activation = pushSkillActivation(ctx.session, skill.name);
      logger.info(
        `技能激活 ${skill.name} (turn=${activation.turnId} id=${activation.id}` +
          `${activation.parentId !== undefined ? ` parent=${activation.parentId}` : ""})`,
      );
      // Lead with the skill's absolute directory so a SKILL.md can reference its
      // bundled scripts as `<技能目录>/...` — no shell-specific path probing, and
      // it stays correct for custom `skills.dirs` locations.
      return { output: `技能目录: ${dirname(skill.path)}\n\n${body.trim() || "(该技能 SKILL.md 正文为空)"}` };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { output: `Error: 读取技能失败: ${msg}`, isError: true };
    }
  },
};
