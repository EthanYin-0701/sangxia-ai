import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseFrontmatter, skillMetadata, splitTopLevel } from "../../src/skills/frontmatter.js";

// SA-86: frontmatter must support list / multi-line values and the fields
// skills need (allowed-tools, user-invocable, …) without changing how
// existing name/description frontmatter parses.

const fm = (block: string) => parseFrontmatter(`---\n${block}\n---\nbody\n`);

describe("parseFrontmatter (subset YAML)", () => {
  it("keeps the existing scalar behaviour", () => {
    const { data, body } = fm(
      [
        "name: demo",
        "description: 'Use when: a, b'",
        "quoted: \"x\"",
        "colon: http://example.com/a:b",
      ].join("\n"),
    );
    assert.equal(data.name, "demo");
    assert.equal(data.description, "Use when: a, b");
    assert.equal(data.quoted, "x");
    assert.equal(data.colon, "http://example.com/a:b");
    assert.equal(body, "body\n");
  });

  it("block scalars (folded / literal) as before", () => {
    const { data } = fm(["description: >-", "  line one", "  line two", "", "  para", "lit: |", "  a", "  b"].join("\n"));
    assert.equal(data.description, "line one line two\npara");
    assert.equal(data.lit, "a\nb");
  });

  it("flow lists, including commas/spaces inside permission expressions and multi-line lists", () => {
    const { data } = fm(
      [
        'allowed-tools: [Read, "Grep", Bash(git add, git commit:*), Bash(git status:*)]',
        "multi: [a,",
        "  b, c]",
      ].join("\n"),
    );
    assert.deepEqual(data["allowed-tools"], ["Read", "Grep", "Bash(git add, git commit:*)", "Bash(git status:*)"]);
    assert.deepEqual(data.multi, ["a", "b", "c"]);
  });

  it("block lists (indented or at column 0)", () => {
    const { data } = fm(["allowed-tools:", "  - Read", "  - 'Bash(npm test:*)'", "other:", "- x", "- y", "name: n"].join("\n"));
    assert.deepEqual(data["allowed-tools"], ["Read", "Bash(npm test:*)"]);
    assert.deepEqual(data.other, ["x", "y"]);
    assert.equal(data.name, "n");
  });

  it("multi-line plain scalars fold; nested mappings are kept raw, not leaked as top-level keys", () => {
    const { data } = fm(["description: first", "  second line", "metadata:", "  author: me", "  name: inner", "name: outer"].join("\n"));
    assert.equal(data.description, "first second line");
    assert.equal(data.metadata, "author: me\nname: inner");
    assert.equal(data.name, "outer");
    assert.equal(data.author, undefined);
  });

  it("double-quoted escapes are decoded", () => {
    assert.equal(fm('description: "say \\"hi\\""').data.description, 'say "hi"');
  });

  it("no frontmatter → empty data, whole body", () => {
    assert.deepEqual(parseFrontmatter("# t\n"), { data: {}, body: "# t\n" });
  });
});

describe("skillMetadata", () => {
  it("extracts known fields and preserves unknown ones", () => {
    const { data } = fm(
      [
        "name: s",
        "description: d",
        "allowed-tools: Bash(git checkout --branch:*), Bash(git add:*), Read",
        "user-invocable: false",
        "disable-model-invocation: true",
        "context: fork",
        "argument-hint: [issue-id]",
        "license: MIT",
      ].join("\n"),
    );
    const meta = skillMetadata(data);
    assert.deepEqual(meta.allowedTools, ["Bash(git checkout --branch:*)", "Bash(git add:*)", "Read"]);
    assert.equal(meta.userInvocable, false);
    assert.equal(meta.disableModelInvocation, true);
    assert.equal(meta.context, "fork");
    // `[issue-id]` is a YAML flow list of one item; the hint keeps its written form.
    assert.equal(meta.argumentHint, "[issue-id]");
    assert.deepEqual(meta.extra, { license: "MIT" });
  });

  it("argument-hint with several bracket groups stays a plain string", () => {
    const { data } = fm("argument-hint: [pr-number] [priority] [assignee]");
    assert.equal(data["argument-hint"], "[pr-number] [priority] [assignee]");
    assert.equal(skillMetadata(data).argumentHint, "[pr-number] [priority] [assignee]");
  });

  it("space-separated allowed-tools string", () => {
    assert.deepEqual(skillMetadata({ "allowed-tools": "Read Grep Bash(git status:*)" }).allowedTools, [
      "Read",
      "Grep",
      "Bash(git status:*)",
    ]);
  });

  it("absent fields stay undefined", () => {
    assert.deepEqual(skillMetadata({ name: "x", description: "y" }), { extra: {} });
  });
});

describe("splitTopLevel", () => {
  it("respects brackets and leading quotes", () => {
    assert.deepEqual(splitTopLevel(`a, "b, c", Bash(x, y), [1, 2]`, ","), ["a", `"b, c"`, "Bash(x, y)", "[1, 2]"]);
    assert.deepEqual(splitTopLevel("Bash(echo it's), Read", ","), ["Bash(echo it's)", "Read"]);
  });
});
