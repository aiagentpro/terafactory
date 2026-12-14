import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { upsertMcpServerEntry, mcpEntryIsCurrent } from "../../cli/src/skills/agents-md.ts";

const ENTRY = {
  name: "codebase-memory",
  version: "1.2.0",
  command: "npx codebase-memory-mcp",
  description: "Knowledge graph for structural queries.",
};

describe("upsertMcpServerEntry — create from scratch", () => {
  let dir: string;
  before(() => { dir = mkdtempSync(join(tmpdir(), "tera-agentsmd-")); });
  after(() => { rmSync(dir, { recursive: true, force: true }); });

  it("creates AGENTS.md with MCP Servers section when absent", () => {
    upsertMcpServerEntry(dir, ENTRY);
    const content = readFileSync(join(dir, "AGENTS.md"), "utf8");
    assert.ok(content.includes("## MCP Servers"));
    assert.ok(content.includes("codebase-memory"));
    assert.ok(content.includes("v1.2.0"));
    assert.ok(content.includes("npx codebase-memory-mcp"));
  });

  it("mcpEntryIsCurrent returns true after writing", () => {
    assert.equal(mcpEntryIsCurrent(dir, "codebase-memory", "1.2.0"), true);
  });

  it("mcpEntryIsCurrent returns false for a different version", () => {
    assert.equal(mcpEntryIsCurrent(dir, "codebase-memory", "2.0.0"), false);
  });
});

describe("upsertMcpServerEntry — append to existing AGENTS.md", () => {
  let dir: string;
  before(() => { dir = mkdtempSync(join(tmpdir(), "tera-agentsmd-append-")); });
  after(() => { rmSync(dir, { recursive: true, force: true }); });

  it("adds MCP Servers section to existing AGENTS.md that has no such section", () => {
    writeFileSync(join(dir, "AGENTS.md"), "# Project\n\nSome existing content.\n");
    upsertMcpServerEntry(dir, ENTRY);
    const content = readFileSync(join(dir, "AGENTS.md"), "utf8");
    assert.ok(content.includes("# Project"), "existing content preserved");
    assert.ok(content.includes("Some existing content."), "existing content preserved");
    assert.ok(content.includes("## MCP Servers"), "section added");
    assert.ok(content.includes("codebase-memory"), "entry added");
  });

  it("appends new entry inside existing ## MCP Servers section", () => {
    writeFileSync(
      join(dir, "AGENTS.md"),
      "# Project\n\n## MCP Servers\n\nExisting server entry.\n\n## Other Section\n\nOther content.\n",
    );
    upsertMcpServerEntry(dir, { ...ENTRY, name: "other-mcp", version: "0.1.0" });
    const content = readFileSync(join(dir, "AGENTS.md"), "utf8");
    assert.ok(content.includes("Existing server entry."), "prior entry preserved");
    assert.ok(content.includes("other-mcp"), "new entry added");
    assert.ok(content.includes("## Other Section"), "other sections preserved");
  });
});

describe("upsertMcpServerEntry — upgrade (replace existing entry)", () => {
  let dir: string;
  before(() => { dir = mkdtempSync(join(tmpdir(), "tera-agentsmd-upgrade-")); });
  after(() => { rmSync(dir, { recursive: true, force: true }); });

  it("replaces the fenced block when version changes", () => {
    upsertMcpServerEntry(dir, ENTRY);
    const before = readFileSync(join(dir, "AGENTS.md"), "utf8");
    assert.ok(before.includes("v1.2.0"), "initial version written");

    upsertMcpServerEntry(dir, { ...ENTRY, version: "2.0.0" });
    const after = readFileSync(join(dir, "AGENTS.md"), "utf8");
    assert.ok(after.includes("v2.0.0"), "new version written");
    assert.ok(!after.includes("v1.2.0"), "old version removed");
  });

  it("is idempotent when called with the same version", () => {
    upsertMcpServerEntry(dir, { ...ENTRY, version: "2.0.0" });
    upsertMcpServerEntry(dir, { ...ENTRY, version: "2.0.0" });
    const content = readFileSync(join(dir, "AGENTS.md"), "utf8");
    const count = (content.match(/v2\.0\.0/g) ?? []).length;
    assert.equal(count, 1, "version appears exactly once after double-write");
  });
});

describe("mcpEntryIsCurrent — absent file", () => {
  it("returns false when AGENTS.md does not exist", () => {
    assert.equal(mcpEntryIsCurrent("/tmp/definitely-not-a-real-dir", "anything", "1.0.0"), false);
  });
});
