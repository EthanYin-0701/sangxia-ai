import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runHookProcess, substituteVars } from "../../src/hooks/exec.js";
import { assertValidHookEntries, resolveHookCommands } from "../../src/hooks/paths.js";
import type { HookEntry, HookPayload } from "../../src/hooks/types.js";

// SA-88：hook 进程支持 argv 数组形态（command + args，不经 shell）。

const payload: HookPayload = {
  hook_event_name: "pre_tool_use",
  session_id: "s1",
  cwd: process.cwd(),
  permission_mode: "default",
  model_id: "m",
  timestamp: "2026-01-01T00:00:00.000Z",
  tool_name: "bash",
};

const opts = (over: Partial<Parameters<typeof runHookProcess>[2]> = {}) => ({
  cwd: process.cwd(),
  shell: null,
  timeoutMs: 10_000,
  onError: "allow" as const,
  env: process.env,
  ...over,
});

const isWindows = process.platform === "win32";

describe("runHookProcess argv form (SA-88)", { skip: isWindows }, () => {
  it("passes args verbatim: spaces, quotes and $() are not shell-interpreted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sangxia-hook-argv-"));
    const marker = join(dir, "pwned");
    const tricky = [`a b`, `"q" 'q'`, `$(touch ${marker})`, "; touch " + marker, "`id`"];
    const script =
      "const fs=require('fs');const env=JSON.parse(fs.readFileSync(0,'utf8'));" +
      "process.stdout.write(JSON.stringify({decision:'deny',reason:JSON.stringify({argv:process.argv.slice(1),event:env.hook_event_name})}))";
    const result = await runHookProcess(
      { command: process.execPath, args: ["-e", script, "--", ...tricky] },
      payload,
      opts(),
    );
    assert.equal(result.failed, false, result.error);
    assert.equal(result.decision, "deny");
    const seen = JSON.parse(result.reason!) as { argv: string[]; event: string };
    assert.deepEqual(seen.argv, tricky); // node -e consumes the `--` separator itself
    assert.equal(seen.event, "pre_tool_use", "stdin envelope must be delivered");
    assert.equal(existsSync(marker), false, "no shell must have run $() / ;");
  });

  it("shell-string form keeps its old behaviour (shell expands variables)", async () => {
    const result = await runHookProcess(
      { command: `echo '{"decision":"deny","reason":"'"$SANGXIA_T_VAR"'"}'` },
      payload,
      opts({ env: { ...process.env, SANGXIA_T_VAR: "from-shell" } }),
    );
    assert.equal(result.decision, "deny");
    assert.equal(result.reason, "from-shell");
  });

  it("substitutes known ${VAR} literally in argv and injects it via env", async () => {
    const root = "/opt/plug in/$(x)";
    const script =
      "process.stdout.write(JSON.stringify({decision:'deny',reason:JSON.stringify([process.argv[1],process.env.CLAUDE_PLUGIN_ROOT])}))";
    const result = await runHookProcess(
      {
        command: process.execPath,
        args: ["-e", script, "${CLAUDE_PLUGIN_ROOT}/hooks/x.py"],
        vars: { CLAUDE_PLUGIN_ROOT: root },
      },
      payload,
      opts(),
    );
    assert.deepEqual(JSON.parse(result.reason!), [`${root}/hooks/x.py`, root]);
  });

  it("exit 2 in argv form denies with stderr reason", async () => {
    const result = await runHookProcess(
      { command: process.execPath, args: ["-e", "process.stderr.write('nope');process.exit(2)"] },
      payload,
      opts(),
    );
    assert.equal(result.decision, "deny");
    assert.equal(result.reason, "nope");
  });

  it("missing executable fails per onError", async () => {
    const result = await runHookProcess(
      { command: "/nonexistent/sangxia-hook-bin", args: [] },
      payload,
      opts({ onError: "deny" }),
    );
    assert.equal(result.failed, true);
    assert.equal(result.decision, "deny");
  });

  it("timeout kills the whole process group (grandchild included)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sangxia-hook-kill-"));
    const late = join(dir, "late");
    // 子进程再起一个孙进程：1.5s 后写文件。进程组被杀则文件永远不会出现。
    const grandchild = `setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(late)},'x'),1500)`;
    const script =
      `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'ignore'});` +
      "setInterval(()=>{},1000)";
    const result = await runHookProcess(
      { command: process.execPath, args: ["-e", script] },
      payload,
      opts({ timeoutMs: 300 }),
    );
    assert.equal(result.failed, true);
    assert.match(result.error ?? "", /超时/);
    await new Promise((r) => setTimeout(r, 2000));
    assert.equal(existsSync(late), false, "grandchild must have been killed with the group");
  });

  it("abort signal cancels a running argv hook", async () => {
    const ac = new AbortController();
    const started = Date.now();
    setTimeout(() => ac.abort(), 200);
    const result = await runHookProcess(
      { command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"] },
      payload,
      opts({ signal: ac.signal }),
    );
    assert.equal(result.cancelled, true);
    assert.ok(Date.now() - started < 5000);
  });
});

describe("runHookProcess output decoding", { skip: isWindows }, () => {
  it("decodes multi-byte UTF-8 split across chunks correctly", async () => {
    // 先写「中」的前 2 个字节，停顿后再写最后 1 个字节：逐块 toString 会产生 U+FFFD。
    const bytes = Buffer.from(`{"decision":"deny","reason":"中文✓"}`, "utf8");
    const cut = bytes.indexOf(Buffer.from("中", "utf8")) + 2;
    const script =
      `const b=Buffer.from(${JSON.stringify(bytes.toString("base64"))},'base64');` +
      `process.stdout.write(b.subarray(0,${cut}));setTimeout(()=>process.stdout.write(b.subarray(${cut})),100)`;
    const result = await runHookProcess({ command: process.execPath, args: ["-e", script] }, payload, opts());
    assert.equal(result.failed, false, result.error);
    assert.equal(result.reason, "中文✓");
  });
});

describe("hook argv config handling", () => {
  it("validates args shape", () => {
    assert.throws(
      () => assertValidHookEntries([{ command: "python3", args: "x" } as unknown as HookEntry], "t"),
      /args 必须是字符串数组/,
    );
    assert.doesNotThrow(() => assertValidHookEntries([{ command: "python3", args: ["a b"] }], "t"));
  });

  it("bare command in argv form is left for PATH lookup; args untouched", () => {
    const [entry] = resolveHookCommands([{ command: "python3", args: ["./x.py"] }], "/base", "t");
    assert.deepEqual(entry, { command: "python3", args: ["./x.py"] });
  });

  it("path-like argv command (with spaces) resolves against the config dir as a whole", () => {
    const dir = mkdtempSync(join(tmpdir(), "sangxia-hook-path-"));
    writeFileSync(join(dir, "my hook.sh"), "#!/bin/sh\n");
    const [entry] = resolveHookCommands([{ command: "./my hook.sh", args: ["a"] }], dir, "t");
    assert.equal(entry!.command, join(dir, "my hook.sh"));
    assert.deepEqual(entry!.args, ["a"]);
    assert.equal(readFileSync(entry!.command, "utf8"), "#!/bin/sh\n");
  });

  it("substituteVars leaves unknown placeholders alone", () => {
    assert.equal(substituteVars("${A}/${B}", { A: "x" }), "x/${B}");
    assert.equal(substituteVars("${A}", undefined), "${A}");
  });
});
