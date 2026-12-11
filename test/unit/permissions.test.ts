import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ClientChannel } from "../../src/acp/client-channel.js";
import { ensurePermission, rememberedRejection } from "../../src/harness/permissions.js";
import type { Tool } from "../../src/harness/tool.js";
import { Session } from "../../src/session.js";

function session(): Session {
  return new Session("unit-perm", "/tmp", [], { readTextFile: false, writeTextFile: false, terminal: false }, "confirm", "m");
}

const tool = { name: "write_file", kind: "edit" } as unknown as Tool;

describe("rememberedRejection (SA-73)", () => {
  it("a reject on any scope key wins over a more specific allow", () => {
    const s = session();
    s.permissions.set("write_file:file:/w/src/a.ts", "allow");
    s.permissions.set("write_file:dir:/w/src", "reject");
    const scope = { lookup: ["write_file:file:/w/src/a.ts", "write_file:dir:/w/src", "write_file:dir:/w"], remember: "write_file:dir:/w/src" };
    assert.equal(rememberedRejection(s, scope), "write_file:dir:/w/src");
  });

  it("checks `remember` even when `lookup` is empty", () => {
    const s = session();
    s.permissions.set("write_file:unscoped", "reject");
    assert.equal(rememberedRejection(s, { lookup: [], remember: "write_file:unscoped" }), "write_file:unscoped");
  });

  it("no reject → undefined", () => {
    const s = session();
    s.permissions.set("write_file", "allow");
    assert.equal(rememberedRejection(s, { lookup: ["write_file"], remember: "write_file" }), undefined);
  });
});

describe("ensurePermission with ignoreRemembered (SA-73)", () => {
  it("still rejects a remembered reject without prompting", async () => {
    const s = session();
    s.permissions.set("write_file", "reject");
    let asked = 0;
    const conn = {
      requestPermission: async () => {
        asked++;
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      },
    } as unknown as ClientChannel;
    const decision = await ensurePermission(conn, s, tool, "c1", "t", {}, undefined, { ignoreRemembered: true });
    assert.equal(decision, "reject");
    assert.equal(asked, 0);
  });

  it("ignores a remembered allow and prompts", async () => {
    const s = session();
    s.permissions.set("write_file", "allow");
    let asked = 0;
    const conn = {
      requestPermission: async () => {
        asked++;
        return { outcome: { outcome: "selected", optionId: "reject_once" } };
      },
    } as unknown as ClientChannel;
    const decision = await ensurePermission(conn, s, tool, "c1", "t", {}, undefined, { ignoreRemembered: true });
    assert.equal(decision, "reject");
    assert.equal(asked, 1);
  });
});
