// (FR-GREEN-03, J15): a new project with no code yet. Setup reports
// it empty, never green, and asks no agent to repair a recipe with nothing to
// run; its walking skeleton is the first story planned from its description,
// and once that adds code the project is proven as any other.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { resolve } from "node:path";

import { bootstrapProject } from "../../cli/src/bootstrap/run.ts";
import { readFindings } from "../../cli/src/bootstrap/findings.ts";
import { projectBootstrap, readBootstrapLog } from "../../cli/src/bootstrap/stream.ts";
import { readiness } from "../../cli/src/bootstrap/words.ts";
import { isReady } from "../../cli/src/bootstrap/types.ts";
import { hasNoCode } from "../../cli/src/services/repo-survey.ts";
import { repo } from "./helpers.ts";

const TF = resolve(import.meta.dirname, "../..");
const TRACE = "0192a000-0000-7000-8000-000000000641";
const who = { id: "cli:test", roles: ["engineering_lead"] as const };
const CONFIG = "project:\n  name: card-desk\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n";

describe("a new project with no code yet (KT-641)", () => {
  it("is told apart from one that has code: docs and terafactory's own files are not code", () => {
    const empty = repo({ "README.md": "# Card desk\n", "docs/idea.md": "x\n", "agentic.config.yaml": CONFIG, "WORKFLOW.md": "---\n---\n", "kanban.md": "## Ready\n", "renovate.json": "{}\n" });
    const code = repo({ "README.md": "x\n", "src/app.ts": "export {};\n" });
    try {
      assert.equal(hasNoCode(empty.root), true);
      assert.equal(hasNoCode(code.root), false);
    } finally {
      empty.cleanup();
      code.cleanup();
    }
  });

  it("is empty, never green, asks no repair agent, and raises no finding about it", async () => {
    const fx = repo({ "README.md": "# Card desk\n", "agentic.config.yaml": CONFIG });
    try {
      let asked = 0;
      const out = await bootstrapProject({ terafactoryRoot: TF, root: fx.root, repair: true, deriveHoldouts: false, fromConfig: false, write: false, requireSandbox: false, who, trace: TRACE, ask: async () => ((asked += 1), { ok: true, answer: "{}" }) });
      assert.deepEqual([out.result.outcome, out.result.stopped?.failure_mode, asked], ["empty", "bootstrap.empty", 0]);
      assert.equal(isReady(out.result.outcome), false, "never green before the skeleton merges");
      assert.deepEqual(readFindings(fx.root).findings.filter((f) => f.kind === "unconverged"), [], "nothing is wrong with an empty project");
      const live = projectBootstrap(readBootstrapLog(fx.root, TRACE));
      const r = readiness({ run: { state: "idle" }, live, recipe: { present: false, digest: null }, baseline: null, baseline_current: null, base: "main" });
      assert.equal(r.headline, "Nothing to prove yet: the repository has no code");
      assert.match(r.detail ?? "", /walking skeleton/);
    } finally {
      fx.cleanup();
    }
  });
});
