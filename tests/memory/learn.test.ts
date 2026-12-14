import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runLearnPhase, summarizeLearn } from "../../cli/src/memory/learn.ts";
import { memoryPath, archivePath, readMemoryFile } from "../../cli/src/memory/memory-file.ts";
import { projectContextPath } from "../../cli/src/memory/project-context.ts";

// Frozen clock (principle D.4): entries dated 2026-04-29 must not be archived by wall-clock drift.
const FROZEN_NOW = new Date("2026-04-29T00:00:00Z");

describe("runLearnPhase", () => {
  let cwd: string;

  before(() => {
    cwd = mkdtempSync(join(tmpdir(), "tera-learn-"));
    writeFileSync(
      join(cwd, "agentic.config.yaml"),
      `project:
  name: "demo"
  languages: [typescript]
  tracker: none
  deploy: none
`,
    );
    writeFileSync(
      join(cwd, "AGENTS.md"),
      `# AGENTS.md

## Project conventions
- Use kebab-case file names.

<!-- terafactory:start -->
## Harness invocation
(generated)
<!-- terafactory:end -->
`,
    );
    writeFileSync(memoryPath(cwd), `## Decisions\n## Patterns\n## Anti-patterns\n## Profile drift\n## Release outcomes\n## Run outcomes\n`);
  });

  after(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("appends a Run-outcomes entry on first call", () => {
    const result = runLearnPhase({
      consumerRoot: cwd,
      delta: {
        workflow: "build",
        traceId: "01jq8n3yp7c8z4",
        date: "2026-04-29",
        outcome: "PASS",
        durationMinutes: 12,
        tokensUsed: 240000,
      },
      options: { now: FROZEN_NOW },
    });
    assert.equal(result.memoryWritten, true);
    assert.equal(result.entryHeading, "build — 2026-04-29 — 01jq8n3yp7c8z4");

    const written = readFileSync(memoryPath(cwd), "utf8");
    assert.match(written, /build — 2026-04-29 — 01jq8n3yp7c8z4/);
    assert.match(written, /Outcome: PASS/);
  });

  it("regenerates project-context.md", () => {
    const ctx = readFileSync(projectContextPath(cwd), "utf8");
    assert.match(ctx, /Project context/);
    assert.match(ctx, /Project profile/);
    assert.match(ctx, /Use kebab-case file names/); // curated AGENTS.md content
    // The fenced terafactory block should NOT bleed into project-context.
    assert.doesNotMatch(ctx, /Harness invocation/);
  });

  it("is idempotent: dedupes a re-run of the same delta", () => {
    runLearnPhase({
      consumerRoot: cwd,
      delta: {
        workflow: "build",
        traceId: "01jq8n3yp7c8z4",
        date: "2026-04-29",
        outcome: "PASS",
        durationMinutes: 12,
        tokensUsed: 240000,
      },
      options: { now: FROZEN_NOW },
    });
    const file = readMemoryFile(memoryPath(cwd));
    // Only one entry remains after dedup.
    assert.equal(file.sections.get("Run outcomes")!.length, 1);
  });

  it("archives older entries to AGENTS.memory.<YYYY-Q>.md", () => {
    // Append an old delta — date ~120 days before the frozen clock. The pass
    // that writes a delta never archives it (protectTraceIds), so the
    // archive happens on the next pass.
    runLearnPhase({
      consumerRoot: cwd,
      delta: {
        workflow: "build",
        traceId: "old-trace-001",
        date: "2026-01-01",
        outcome: "PASS",
      },
      options: { now: FROZEN_NOW, archiveAfterDays: 30 },
    });
    runLearnPhase({
      consumerRoot: cwd,
      delta: {
        workflow: "build",
        traceId: "next-trace-002",
        date: "2026-04-29",
        outcome: "PASS",
        // Distinct body so dedup does not merge it into the old entry.
        durationMinutes: 7,
        tokensUsed: 90000,
        notes: "second pass drives the archive of the older entry",
      },
      options: { now: FROZEN_NOW, archiveAfterDays: 30 },
    });

    const arcPath = archivePath(cwd, new Date("2026-01-01T00:00:00Z"));
    assert.ok(existsSync(arcPath), "archive file should exist");
    const arc = readMemoryFile(arcPath);
    const archived = arc.sections.get("Run outcomes")!;
    assert.equal(archived.length, 1);
    assert.equal(archived[0]!.traceId, "old-trace-001");

    // Live memory no longer contains the old entry.
    const live = readMemoryFile(memoryPath(cwd));
    const liveTraces = live.sections
      .get("Run outcomes")!
      .map((e) => e.traceId);
    assert.ok(!liveTraces.includes("old-trace-001"));
  });

  it("summarizeLearn produces a non-empty CLI line", () => {
    const result = runLearnPhase({
      consumerRoot: cwd,
      delta: {
        workflow: "verify",
        traceId: "01jq8n9aaa",
        date: "2026-04-29",
        outcome: "FAIL",
      },
      options: { now: FROZEN_NOW },
    });
    const line = summarizeLearn(result);
    assert.match(line, /learn:/);
    assert.match(line, /verify/);
  });
});
