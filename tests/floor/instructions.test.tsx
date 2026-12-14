// (FR-PROV-01, design.md §13.7): the Instructions tab shows what
// terafactory told each agent, exactly as received and checked against the
// attempt's recorded digest, and what it enforced; a retry shows its
// feedback; an altered prompt fails visibly; the inspector's instructions
// show; only transcript readers see any of it, and the read is audited.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { buildUnitDetail } from "../../cli/src/floor/unit-detail.ts";
import { builderParts } from "../../cli/src/floor/instructions.ts";
import { contractValidator, describeContractErrors } from "../../cli/src/schema/contracts.ts";
import { UnitPage } from "../../floor-client/src/components/UnitPage.tsx";

const sha = (s: string): string => `sha256:${createHash("sha256").update(s).digest("hex")}`;
const PROMPT = [
  "You are working on U1. Follow the repository's standard work.",
  "## Ticket U1: Parse dates",
  "Accept ISO dates.\nU1-AC1: given '2026-09-28', when parsed, then the date is returned.",
  "## Repository guidance (AGENTS.md)\n\nRun npm test before you finish.",
  "## Recent lessons (AGENTS.memory.md)\n\n### Dates need a timezone\n\nAlways pass UTC.",
].join("\n\n") + "\n";
const FEEDBACK = "Gate test.unit failed: expected 2026-09-28, got 2026-09-27.";

function seed(root: string): { runDir: string } {
  const runs = join(root, ".terafactory", "runtime", "runs");
  mkdirSync(runs, { recursive: true });
  const runDir = join(runs, "R1");
  const scheduler = { kind: "system" as const, component: "scheduler" };
  const registry = RunRegistry.create(runDir, "none:R1", scheduler, undefined, { runId: "R1" });
  registry.transitionUnit("U1", "planned", scheduler);
  registry.recordUnitEvent("U1", "context.unavailable", { provider_id: "docs", reason: "command_not_found" }, scheduler);
  registry.recordUnitEvent("U1", "attempt.feedback", { reason: "gates_failed", next_attempt_no: 2, failed: ["test.unit"], text: FEEDBACK }, scheduler, 1);
  const retry = `${PROMPT}\n\n---\n\n${FEEDBACK}\n`;
  for (const [n, prompt, transcript] of [[1, PROMPT, "[command] rm -rf / -> decline (not allowed)\n[agent] done\n"], [2, retry, "[agent] fixed\n"]] as const) {
    const dir = join(runDir, "attempts", "U1", String(n));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "prompt.md"), prompt);
    writeFileSync(join(dir, "transcript"), transcript);
    writeFileSync(join(dir, `provenance-attempt-${n}.json`), JSON.stringify({
      station: "builder", inputs: { prompt_digest: sha(prompt), workflow_digest: sha("workflow"), policy_digest: sha("policy"), permission_tier: "medium", agent_settings: "isolated", allowed_commands: [], write_scope: ["."], context_providers: [{ id: "tracker" }] },
      execution: { tool_calls: { count: 4, by_kind: {}, blocked_by_policy: n === 1 ? 1 : 0 } },
    }));
  }
  const inspection = join(runDir, "inspection", "U1");
  mkdirSync(inspection, { recursive: true });
  const inspectorPrompt = "Write holdout tests for U1's criteria. Never show them to the builder.\n\nU1-AC1: ...\n";
  writeFileSync(join(inspection, "prompt.md"), inspectorPrompt);
  writeFileSync(join(inspection, "provenance-attempt-1.json"), JSON.stringify({ station: "inspector", inputs: { prompt_digest: sha(inspectorPrompt), policy_digest: sha("policy"), permission_tier: "medium", write_scope: ["holdout/"] } }));
  return { runDir };
}

const detailFor = (root: string, roles: ("engineering_lead" | "stakeholder")[], audited: string[] = []) =>
  buildUnitDetail("U1", { consumerRoot: root, state: projectFactoryState(loadFactoryEvents(root), { now: new Date("2026-09-28T12:00:00Z") }), roles, subject: { own: true }, audit: (c) => audited.push(c) })!;

describe("the Instructions tab (KT-179)", () => {
  it("cuts a prompt into what prompt.ts assembled, with a retry's feedback last", () => {
    const parts = builderParts(`${PROMPT}\n\n---\n\n${FEEDBACK}\n`, "U1", FEEDBACK);
    assert.deepEqual(parts.map((p) => p.kind), ["standard_work", "ticket", "agents_md", "lessons", "feedback"]);
    assert.match(parts[1]!.text, /^## Ticket U1: Parse dates[\s\S]*U1-AC1/);
    assert.equal(parts[4]!.text, FEEDBACK);
  });

  it("shows each attempt's instructions, verified, and what was enforced; a retry its feedback; the inspector its own", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-instr-"));
    try {
      seed(root);
      const audited: string[] = [];
      const d = detailFor(root, ["engineering_lead"], audited);
      const check = contractValidator().check("unit-detail.schema.yaml", d);
      assert.ok(check.ok, check.ok ? "" : describeContractErrors(check.errors));
      const [a1, a2, insp] = d.sections.instructions.attempts!;
      assert.deepEqual([a1!.verified, a2!.verified, insp!.verified], ["verified", "verified", "verified"]);
      assert.deepEqual(a1!.enforced, { permission_tier: "medium", agent_settings: "isolated", allowed_commands: [], write_scope: ["."], tool_calls: 4, refused: 1, refusals: ["[command] rm -rf / -> decline (not allowed)"] });
      assert.deepEqual(a1!.context_unavailable, [{ id: "docs", reason: "command_not_found" }]);
      assert.equal(a2!.parts.at(-1)!.text, FEEDBACK);
      assert.deepEqual([insp!.role, insp!.station, insp!.enforced.write_scope], ["inspector", "inspector", ["holdout/"]]);
      assert.ok(audited.includes("transcript"));
      const page = renderToString(<UnitPage detail={d} initialTab="instructions" />);
      assert.match(page, /Builder, attempt 2[\s\S]*Feedback from the previous attempt[\s\S]*expected 2026-09-28/);
      assert.match(page, /What terafactory refused \(1\)/);
      assert.match(page, /Verified: matches the digest/);
      assert.match(page, /<dt>Personal agent settings<\/dt><dd>Not loaded<\/dd>/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("says so, visibly, when a stored prompt no longer matches its recorded digest", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-instr-"));
    try {
      const { runDir } = seed(root);
      writeFileSync(join(runDir, "attempts", "U1", "1", "prompt.md"), PROMPT.replace("npm test", "nothing"));
      const d = detailFor(root, ["engineering_lead"]);
      assert.equal(d.sections.instructions.attempts![0]!.verified, "mismatch");
      assert.match(renderToString(<UnitPage detail={d} initialTab="instructions" />), /role="alert">Does not match the digest recorded for this attempt/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("is withheld from a role that cannot read the transcript", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-instr-"));
    try {
      seed(root);
      const audited: string[] = [];
      const d = detailFor(root, ["stakeholder"], audited);
      assert.equal(d.sections.instructions.status, "withheld");
      assert.equal(d.sections.instructions.attempts, undefined);
      assert.ok(!audited.includes("transcript"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
