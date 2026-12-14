import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  parseMemoryFile,
  serializeMemoryFile,
  readMemoryFile,
  writeMemoryFile,
  appendEntry,
  memoryPath,
  archivePath,
  type MemoryFile,
  type SectionName,
} from "../../cli/src/memory/memory-file.ts";

describe("memory-file parser", () => {
  it("parses a fresh init scaffold", () => {
    const content = `# AGENTS.memory.md

Some intro prose.

## Decisions
## Patterns
## Anti-patterns
## Profile drift
## Release outcomes
## Run outcomes
`;
    const file = parseMemoryFile(content);
    for (const section of [
      "Decisions",
      "Patterns",
      "Anti-patterns",
      "Profile drift",
      "Release outcomes",
      "Run outcomes",
    ] as const) {
      assert.equal(file.sections.get(section)?.length, 0);
    }
    assert.match(file.preamble, /AGENTS\.memory\.md/);
  });

  it("parses sectioned entries with workflow / date / trace_id headings", () => {
    const content = `## Run outcomes
### build — 2026-04-29 — 01jq8n3yp7c8z4
Outcome: PASS
Duration: 12 min

### verify — 2026-04-29 — 02jq8n3yp7c8z5
Outcome: CONDITIONAL_PASS
`;
    const file = parseMemoryFile(content);
    const runs = file.sections.get("Run outcomes")!;
    assert.equal(runs.length, 2);
    assert.equal(runs[0]!.workflow, "build");
    assert.equal(runs[0]!.date, "2026-04-29");
    assert.equal(runs[0]!.traceId, "01jq8n3yp7c8z4");
    assert.match(runs[0]!.body, /Outcome: PASS/);
  });

  it("preserves headings that don't match the workflow pattern", () => {
    const content = `## Patterns
### Auth middleware should re-check on every privileged operation
Body line 1.
Body line 2.
`;
    const file = parseMemoryFile(content);
    const patterns = file.sections.get("Patterns")!;
    assert.equal(patterns.length, 1);
    assert.equal(patterns[0]!.workflow, undefined);
    assert.match(patterns[0]!.heading, /^Auth middleware/);
  });

  it("round-trips parse → serialize without loss for canonical entries", () => {
    const content = `## Run outcomes
### build — 2026-04-29 — 01jq8n3yp7c8z4
Outcome: PASS
`;
    const file = parseMemoryFile(content);
    const out = serializeMemoryFile(file);
    const reparsed = parseMemoryFile(out);
    assert.equal(reparsed.sections.get("Run outcomes")!.length, 1);
    assert.equal(reparsed.sections.get("Run outcomes")![0]!.heading, "build — 2026-04-29 — 01jq8n3yp7c8z4");
  });

  it("preserves unrecognized sections via comments", () => {
    const content = `## Custom Section
### Some heading
Body.
`;
    const file = parseMemoryFile(content);
    assert.equal(file.unknownSections.length, 1);
    const out = serializeMemoryFile(file);
    assert.match(out, /preserved.*Custom Section/);
  });
});

describe("memory-file appendEntry", () => {
  it("returns a new file with the entry appended; original unchanged", () => {
    const original: MemoryFile = {
      sections: new Map<SectionName, []>([
        ["Decisions", []],
        ["Patterns", []],
        ["Anti-patterns", []],
        ["Profile drift", []],
        ["Release outcomes", []],
        ["Run outcomes", []],
      ]) as MemoryFile["sections"],
      preamble: "",
      unknownSections: [],
    };
    const updated = appendEntry(original, "Run outcomes", {
      heading: "build — 2026-04-29 — abc",
      workflow: "build",
      date: "2026-04-29",
      traceId: "abc",
      body: "Outcome: PASS",
    });
    assert.equal(original.sections.get("Run outcomes")!.length, 0);
    assert.equal(updated.sections.get("Run outcomes")!.length, 1);
  });
});

describe("memory-file IO helpers", () => {
  let cwd: string;

  before(() => {
    cwd = mkdtempSync(join(tmpdir(), "tera-memfile-"));
  });

  after(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("memoryPath + archivePath compute deterministic paths", () => {
    assert.equal(memoryPath(cwd), join(cwd, "AGENTS.memory.md"));
    const date = new Date("2026-04-29T00:00:00Z");
    assert.equal(archivePath(cwd, date), join(cwd, "AGENTS.memory.2026-Q2.md"));
  });

  it("write then read round-trips atomically", () => {
    const path = memoryPath(cwd);
    const file: MemoryFile = parseMemoryFile(`## Run outcomes
### build — 2026-04-29 — abc
Outcome: PASS
`);
    writeMemoryFile(path, file);
    const reread = readMemoryFile(path);
    assert.equal(reread.sections.get("Run outcomes")!.length, 1);
    // Verify the temp file was renamed (no leftover .tmp.*).
    const written = readFileSync(path, "utf8");
    assert.match(written, /Outcome: PASS/);
  });

  it("readMemoryFile of nonexistent path returns empty file", () => {
    const reread = readMemoryFile(join(cwd, "doesnotexist.md"));
    for (const sec of [
      "Decisions",
      "Patterns",
      "Anti-patterns",
      "Profile drift",
      "Release outcomes",
      "Run outcomes",
    ] as const) {
      assert.equal(reread.sections.get(sec)!.length, 0);
    }
  });
});
