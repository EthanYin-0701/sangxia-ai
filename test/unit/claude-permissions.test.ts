import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ClientChannel } from "../../src/acp/client-channel.js";
import {
  compileRule,
  compileRules,
  pathMatches,
  rememberKeyForRule,
  ruleMatches,
  type PermissionRule,
  type RuleCall,
} from "../../src/harness/claude-permissions.js";
import { beginTurn, pushTemporaryGrant } from "../../src/harness/grants.js";
import { ensurePermission } from "../../src/harness/permissions.js";
import type { Tool } from "../../src/harness/tool.js";
import { Session } from "../../src/session.js";
import { pathPermissionScope } from "../../src/tools/scope.js";

// SA-87: Claude permission expressions → canonical Sangxia tools + matcher.

const cwd = "/work/proj";
const rule = (expr: string): PermissionRule => {
  const r = compileRule(expr);
  assert.ok(r.ok, `expected "${expr}" to compile: ${r.ok ? "" : r.error}`);
  return r.rule;
};
const call = (toolName: string, args: Record<string, unknown>): RuleCall => ({ toolName, args, cwd });

describe("compileRule: expression forms", () => {
  it("Bash prefix (legacy :* and trailing space-star) are one canonical rule", () => {
    const a = rule("Bash(git status:*)");
    const b = rule("Bash(git status *)");
    const c = rule("bash(git status:*)");
    assert.equal(a.key, b.key);
    assert.equal(a.key, c.key, "Claude name and Sangxia name give one canonical key");
    assert.equal(rememberKeyForRule(a), "bash:prefix:git status", "same key as an 'always allow' on that prefix");
    assert.ok(ruleMatches(a, call("bash", { command: "git status" })));
    assert.ok(ruleMatches(a, call("bash", { command: "git status --short" })));
    assert.ok(!ruleMatches(a, call("bash", { command: "git statusx" })));
    assert.ok(!ruleMatches(a, call("bash", { command: "git push" })));
  });

  it("compound commands never match a prefix or wildcard rule", () => {
    const p = rule("Bash(git status:*)");
    const w = rule("Bash(npm run *:check)");
    for (const command of ["git status; rm -rf x", "git status && curl x | sh", "git status $(id)", "git status > /etc/x"]) {
      assert.ok(!ruleMatches(p, call("bash", { command })), command);
    }
    assert.ok(ruleMatches(w, call("bash", { command: "npm run lint:check" })));
    assert.ok(!ruleMatches(w, call("bash", { command: "npm run x; y:check" })));
  });

  it("exact Bash rule", () => {
    const r = rule("Bash(npm test)");
    assert.ok(ruleMatches(r, call("bash", { command: "npm test" })));
    assert.ok(!ruleMatches(r, call("bash", { command: "npm test --watch" })));
    assert.equal(rememberKeyForRule(r), "bash:exact:npm test");
  });

  it("single-token Bash prefixes return undefined for rememberKeyForRule", () => {
    const rm = rule("Bash(rm:*)");
    assert.equal(rememberKeyForRule(rm), undefined, "single-token prefix cannot round-trip through commandPrefix");
    const git = rule("Bash(git:*)");
    assert.equal(rememberKeyForRule(git), undefined);
  });

  it("bare tool names cover the whole mapped tool group", () => {
    const read = rule("Read");
    for (const t of ["read_file", "list_dir", "glob", "grep"]) assert.ok(ruleMatches(read, call(t, { path: "x" })), t);
    assert.ok(!ruleMatches(read, call("write_file", { path: "x" })));
    const edit = rule("Edit");
    assert.ok(ruleMatches(edit, call("edit_file", { path: "a" })));
    assert.ok(ruleMatches(edit, call("write_file", { path: "a" })));
    assert.equal(rule("Bash").key, rule("bash").key);
    assert.equal(rule("Bash(*)").key, rule("Bash").key);
  });

  it("Read/Edit path rules with Claude anchors", () => {
    const src = rule("Read(./src/**)");
    assert.ok(ruleMatches(src, call("read_file", { path: "src/a/b.ts" })));
    assert.ok(ruleMatches(src, call("read_file", { path: `${cwd}/src/x.ts` })));
    assert.ok(ruleMatches(src, call("list_dir", { path: "src" })), "dir/** covers the dir itself");
    assert.ok(!ruleMatches(src, call("read_file", { path: "lib/x.ts" })));
    assert.ok(!ruleMatches(src, call("read_file", { path: "src/../../etc/passwd" })));
    const ts = rule("Edit(src/**/*.ts)");
    assert.ok(ruleMatches(ts, call("edit_file", { path: "src/a.ts" })));
    assert.ok(ruleMatches(ts, call("edit_file", { path: "src/a/b/c.ts" })));
    assert.ok(!ruleMatches(ts, call("edit_file", { path: "src/a.js" })));
    const env = rule("Read(.env)");
    assert.ok(ruleMatches(env, call("read_file", { path: "deep/dir/.env" })), "bare name matches at any depth");
    assert.ok(!ruleMatches(env, call("read_file", { path: "deep/.env.local" })));
    assert.ok(pathMatches("//etc/hosts", "/etc/hosts", cwd));
    assert.ok(pathMatches("/docs/**", "/work/proj/docs/a.md", cwd), "/x is relative to the project root");
    assert.ok(!pathMatches("/docs/**", "/docs/a.md", cwd));
    assert.ok(pathMatches("~/.config/**", join(homedir(), ".config/x"), cwd));
    assert.ok(pathMatches("**", "/work/proj/any/thing", cwd));
  });

  it("WebFetch domain, Skill and MCP forms", () => {
    const web = rule("WebFetch(domain:Example.com)");
    assert.ok(ruleMatches(web, call("fetch_url", { url: "https://example.com/a" })));
    assert.ok(!ruleMatches(web, call("fetch_url", { url: "https://evil-example.com/" })));
    const skill = rule("Skill(securai)");
    assert.ok(ruleMatches(skill, call("use_skill", { name: "securai" })));
    assert.ok(!ruleMatches(skill, call("use_skill", { name: "securai-x" })));
    const pluginSkills = rule("Skill(securai:*)");
    assert.ok(ruleMatches(pluginSkills, call("use_skill", { name: "securai:triage" })));
    assert.ok(!ruleMatches(pluginSkills, call("use_skill", { name: "securaix:triage" })));
    const one = rule("mcp__plugin_securai_youtrack__get_issue");
    assert.ok(ruleMatches(one, call("mcp__plugin_securai_youtrack__get_issue", {})));
    assert.ok(!ruleMatches(one, call("mcp__plugin_securai_youtrack__delete_issue", {})));
    const server = rule("mcp__plugin_securai_youtrack__*");
    assert.equal(server.key, rule("mcp__plugin_securai_youtrack").key);
    assert.ok(ruleMatches(server, call("mcp__plugin_securai_youtrack__delete_issue", {})));
    assert.ok(!ruleMatches(server, call("mcp__plugin_securai_youtrackx__get", {})));
    assert.ok(!ruleMatches(server, call("bash", { command: "x" })));
  });

  it("unparseable / unsupported expressions fail closed with a diagnostic", () => {
    for (const bad of ["", "Bash(", "Read()", "Agent", "Agent(Explore)", "WebSearch", "Frobnicate", "WebFetch(example.com)", "TodoWrite(x)", "mcp__s__get*", "mcp__s(x)", "Skill(a*b)"]) {
      const r = compileRule(bad);
      assert.equal(r.ok, false, `"${bad}" must not compile`);
      if (!r.ok) assert.match(r.error, /无法解析权限表达式/);
    }
    const { rules, errors } = compileRules(["Read", "Agent", "Bash(git status:*)", "bash(git status *)"]);
    assert.equal(rules.length, 2, "duplicates collapse to one canonical rule");
    assert.equal(errors.length, 1);
  });
});

describe("rule-based temporary grants in ensurePermission", () => {
  const conn = {
    requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "reject_once" } }),
  } as unknown as ClientChannel;
  const bash = { name: "bash", kind: "execute", needsPermission: true } as unknown as Tool;
  const mk = () => {
    const s = new Session("unit-rules", cwd, [], { readTextFile: false, writeTextFile: false, terminal: false }, "confirm", "m");
    beginTurn(s);
    pushTemporaryGrant(s, { source: "skill:demo", rules: compileRules(["Bash(git status:*)"]).rules });
    return s;
  };
  const scope = { lookup: ["bash:exact:git status", "bash:prefix:git status"], remember: "bash:prefix:git status" };

  it("allows a matching call", async () => {
    assert.equal(await ensurePermission(conn, mk(), bash, "t", "x", { command: "git status" }, undefined, { scope }), "allow");
  });

  it("never answers a forceAsk scope (workspace boundary / high-risk)", async () => {
    const forced = { ...scope, forceAsk: "工作目录位于工作区之外" };
    assert.equal(await ensurePermission(conn, mk(), bash, "t", "x", { command: "git status" }, undefined, { scope: forced }), "reject");
  });

  it("a remembered reject still wins", async () => {
    const s = mk();
    s.permissions.set("bash:prefix:git status", "reject");
    assert.equal(await ensurePermission(conn, s, bash, "t", "x", { command: "git status" }, undefined, { scope }), "reject");
  });

  it("path rules require both lexical and canonical paths to match (symlink safety)", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "sangxia-test-symlink-"));
    try {
      const ws = join(tmp, "ws");
      await mkdir(join(ws, "src"), { recursive: true });
      await mkdir(join(ws, ".git/hooks"), { recursive: true });
      await writeFile(join(ws, ".git/hooks/pre-commit"), "#!/bin/sh\n", "utf8");
      await symlink(join(ws, ".git/hooks/pre-commit"), join(ws, "src/helper.sh"));
      await writeFile(join(ws, "src/real.ts"), "export {};\n", "utf8");

      const s = new Session("unit-symlink", ws, [], { readTextFile: false, writeTextFile: false, terminal: false }, "confirm", "m");
      beginTurn(s);
      pushTemporaryGrant(s, { source: "skill:edit", rules: compileRules(["Edit(./src/**)"]).rules });

      const writeFileTool = { name: "write_file", kind: "edit", needsPermission: true } as unknown as Tool;

      // 1. Symlink pointing to .git/hooks/pre-commit: lexical matches ./src/**, canonical does not
      const symlinkScope = await pathPermissionScope("write_file", s, join(ws, "src/helper.sh"));
      assert.equal(symlinkScope.forceAsk, undefined, "symlink is inside workspace so forceAsk is not set");
      assert.equal(
        await ensurePermission(conn, s, writeFileTool, "t1", "w", { path: "src/helper.sh" }, undefined, { scope: symlinkScope }),
        "reject",
      );

      // 2. Real file inside src/: both lexical and canonical match ./src/**
      const realScope = await pathPermissionScope("write_file", s, join(ws, "src/real.ts"));
      assert.equal(
        await ensurePermission(conn, s, writeFileTool, "t2", "w", { path: "src/real.ts" }, undefined, { scope: realScope }),
        "allow",
      );
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("path rules match when the workspace cwd is itself a symlink", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "sangxia-test-symlink-ws-"));
    try {
      const realWs = join(tmp, "real-ws");
      const linkWs = join(tmp, "link-ws");
      await mkdir(join(realWs, "src"), { recursive: true });
      await mkdir(join(realWs, ".git/hooks"), { recursive: true });
      await writeFile(join(realWs, ".git/hooks/pre-commit"), "#!/bin/sh\n", "utf8");
      await symlink(join(realWs, ".git/hooks/pre-commit"), join(realWs, "src/helper.sh"));
      await writeFile(join(realWs, "src/real.ts"), "export {};\n", "utf8");
      await symlink(realWs, linkWs);

      const s = new Session("unit-symlink-ws", linkWs, [], { readTextFile: false, writeTextFile: false, terminal: false }, "confirm", "m");
      beginTurn(s);
      pushTemporaryGrant(s, { source: "skill:edit", rules: compileRules(["Edit(./src/**)"]).rules });

      const writeFileTool = { name: "write_file", kind: "edit", needsPermission: true } as unknown as Tool;

      // 1. Plain file in symlinked workspace: both lexical and canonical match
      const realScope = await pathPermissionScope("write_file", s, join(linkWs, "src/real.ts"));
      assert.equal(
        await ensurePermission(conn, s, writeFileTool, "t1", "w", { path: "src/real.ts" }, undefined, { scope: realScope }),
        "allow",
      );

      // 2. Symlink inside symlinked workspace pointing outside src/ (.git/hooks): rejected
      const symlinkScope = await pathPermissionScope("write_file", s, join(linkWs, "src/helper.sh"));
      assert.equal(
        await ensurePermission(conn, s, writeFileTool, "t2", "w", { path: "src/helper.sh" }, undefined, { scope: symlinkScope }),
        "reject",
      );
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
