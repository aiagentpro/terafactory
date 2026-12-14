// W4-PLAN-002, FR-PLAN-01. An oversized ticket becomes child
// tickets with acceptance criteria, predicted files and dependency links;
// every child validates against the unit-plan schema with no placeholder
// and no manual gate, or nothing is created. Real round-trip through the
// shipped tracker=none adapter (principle I.10).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

import {
  decomposeTicket,
  DecompositionRejectedError,
  planNotes,
  readUnitPlan,
  renderChildDescription,
  trackerChildSink,
  TrackerWriteError,
  validateUnitPlan,
  type ChildTicketSink,
} from "../../cli/src/loop/decompose.ts";
import { UNIT_PLAN_BLOCK_FENCE } from "../../cli/src/loop/unit-block.ts";
import type { UnitPlan } from "../../cli/src/types/generated/unit-plan.ts";

const TERAFACTORY_ROOT = resolve(import.meta.dirname, "../..");
const PARENT = "DEMO-40";

function plan(): UnitPlan {
  return {
    schema_version: 1,
    parent: PARENT,
    children: [
      {
        ref: "api",
        title: "Add the /health route",
        acceptance_criteria: [
          { ac_id: "DEMO-40-AC1", given: "the service is running", when: "GET /health is called", then: "it answers 200 with the build version", priority: "must", check: "test.integration", check_ref: "health.route.returns-version" },
        ],
        predicted_files: ["src/routes/health.ts", "tests/health.test.ts"],
        risk: { level: "low" },
      },
      {
        ref: "probe",
        title: "Wire the readiness probe to /health",
        depends_on: ["api"],
        acceptance_criteria: [
          { ac_id: "DEMO-40-AC2", given: "the deploy manifest", when: "the pod starts", then: "the readiness probe targets /health", priority: "should", check: "test.unit", check_ref: "manifest.readiness-probe" },
          { ac_id: "DEMO-40-AC3", given: "a slow dependency", when: "startup exceeds 30s", then: "the probe keeps the pod unready", priority: "could", check: "NOT_ASSESSED" },
        ],
        predicted_files: ["deploy/manifest.yaml"],
        risk: { level: "medium", dimensions: ["external"] },
        estimate: { tokens_p50: 40000, tokens_p90: 90000, minutes_p50: 6, minutes_p90: 15 },
      },
    ],
  };
}

type LoosePlan = { parent: string; children: (Record<string, unknown> & { acceptance_criteria: Record<string, unknown>[] })[] };

/** A deliberately malformed copy of plan() — typed loosely so a test can break any field. */
function mutate(fn: (p: LoosePlan) => void): unknown {
  const p = structuredClone(plan()) as unknown as LoosePlan;
  fn(p);
  return p;
}

class RecordingSink implements ChildTicketSink {
  readonly created: string[] = [];
  readonly links: [string, string][] = [];
  readonly started: string[] = [];
  constructor(private readonly failOnCreate?: string, private readonly failOnStart?: string) {}
  async create(child: { ref: string }): Promise<string> {
    if (child.ref === this.failOnCreate) throw new Error("tracker down");
    this.created.push(child.ref);
    return `KEY-${child.ref}`;
  }
  async link(childKey: string, dependencyKey: string): Promise<void> {
    this.links.push([childKey, dependencyKey]);
  }
  async start(childKey: string): Promise<void> {
    if (childKey === this.failOnStart) throw new Error("transition refused");
    this.started.push(childKey);
  }
}

async function problemsOf(doc: unknown): Promise<string[]> {
  const v = await validateUnitPlan(doc, PARENT, TERAFACTORY_ROOT);
  return v.ok ? [] : v.problems.map((p) => `${p.path} ${p.problem}`);
}

describe("validateUnitPlan — schema, no placeholder, no manual gate (FR-PLAN-01)", () => {
  it("accepts a complete plan and orders dependencies first", async () => {
    const v = await validateUnitPlan(plan(), PARENT, TERAFACTORY_ROOT);
    assert.equal(v.ok, true);
    if (v.ok) assert.deepEqual(v.order, ["api", "probe"]);
  });

  it("rejects schema violations: one child, missing predicted files, a `manual` check", async () => {
    const cases: [string, unknown][] = [
      ["single child", mutate((p) => p.children.splice(1))],
      ["no predicted files", mutate((p) => (p.children[0]!["predicted_files"] = []))],
      ["manual check", mutate((p) => (p.children[0]!.acceptance_criteria[0]!["check"] = "manual"))],
      ["no acceptance criteria", mutate((p) => (p.children[1]!["acceptance_criteria"] = []))],
    ];
    for (const [name, doc] of cases) assert.notDeepEqual(await problemsOf(doc), [], name);
  });

  it("accepts a criterion that names its proof method and no test (ADR-070)", async () => {
    for (const check of ["holdout.acceptance", "holdout.rule", "command.lint"]) {
      assert.deepEqual(await problemsOf(mutate((p) => {
        p.children[0]!.acceptance_criteria[0]!["check"] = check;
        delete p.children[0]!.acceptance_criteria[0]!["check_ref"];
      })), [], check);
    }
  });

  it("accepts a check named as certify.required_gates names it: a hyphenated command check or a CI check run (2026-09-30)", async () => {
    for (const check of ["command.python-checks", "python-checks", "ci / test (3.12)"]) {
      assert.deepEqual(await problemsOf(mutate((p) => (p.children[0]!.acceptance_criteria[0]!["check"] = check))), [], check);
    }
    assert.notDeepEqual(await problemsOf(mutate((p) => (p.children[0]!.acceptance_criteria[0]!["check"] = "manual review"))), [], "a person is never a gate");
  });

  it("accepts children named with underscores, as an agent may name them (residual_paths, AW-12)", async () => {
    const renamed = mutate((p) => {
      p.children[0]!["ref"] = "residual_paths";
      (p.children[1]!["depends_on"] as string[]).splice(0, 1, "residual_paths");
    });
    assert.deepEqual(await problemsOf(renamed), []);
    assert.notDeepEqual(await problemsOf(mutate((p) => (p.children[0]!["ref"] = "Residual Paths"))), [], "still one plain name");
  });

  it("rejects placeholder text anywhere in the plan", async () => {
    const cases: unknown[] = [
      mutate((p) => (p.children[0]!["title"] = "TBD")),
      mutate((p) => (p.children[1]!["predicted_files"] = ["src/components/<component name>.tsx"])),
      mutate((p) => (p.children[0]!.acceptance_criteria[0]!["then"] = "...")),
      mutate((p) => (p.children[1]!["description"] = "TODO: work out the probe")),
    ];
    for (const doc of cases) assert.match((await problemsOf(doc)).join("\n"), /placeholder text/);
  });

  it("does not mistake code generics for placeholders", async () => {
    const doc = mutate((p) => (p.children[0]!.acceptance_criteria[0]!["then"] = "it returns Option<T> as a Result<Version, Error>"));
    assert.deepEqual(await problemsOf(doc), []);
  });

  it("rejects a check that names a person, and takes people in what a criterion says as behaviour (ADR-097)", async () => {
    for (const check of ["manual review", "human sign-off", "the product owner approves"]) {
      const doc = mutate((p) => (p.children[0]!.acceptance_criteria[0]!["check"] = check));
      assert.match((await problemsOf(doc)).join("\n"), /manual gate/, check);
    }
    // An approvals app or a fraud feature: people approving and reviewing is what it does, proven by a check.
    for (const then of ["the request is flagged for manual review", "the request shows as approved when the product owner approves the request"]) {
      const doc = mutate((p) => (p.children[0]!.acceptance_criteria[0]!["then"] = then));
      assert.deepEqual(await problemsOf(doc), [], then);
    }
  });

  it("takes text that only mentions a placeholder as content (ADR-097)", async () => {
    for (const [field, text] of [["title", "Remove the TODO comments"], ["then", "the <user-list> element shows every user"], ["when", "the user runs open <file>"], ["then", "the [Add item] button opens the form"]] as const) {
      const doc = mutate((p) => (field === "title" ? (p.children[0]!["title"] = text) : (p.children[0]!.acceptance_criteria[0]![field] = text)));
      assert.deepEqual(await problemsOf(doc), [], text);
    }
  });

  it("rejects unknown and self dependencies, cycles, duplicate refs and ac_ids, and a plan for another parent", async () => {
    const cases: [string, unknown, RegExp][] = [
      ["unknown dep", mutate((p) => (p.children[1]!["depends_on"] = ["nope"])), /unknown sibling ref nope/],
      ["self dep", mutate((p) => (p.children[0]!["depends_on"] = ["api"])), /cannot depend on itself/],
      ["cycle", mutate((p) => (p.children[0]!["depends_on"] = ["probe"])), /dependency cycle/],
      ["dup ref", mutate((p) => (p.children[1]!["ref"] = "api")), /duplicate ref api/],
      ["dup ac", mutate((p) => (p.children[1]!.acceptance_criteria[0]!["ac_id"] = "DEMO-40-AC1")), /duplicate ac_id/],
    ];
    for (const [name, doc, pattern] of cases) assert.match((await problemsOf(doc)).join("\n"), pattern, name);
  });

  it("lets a story revise only one it depends on, and records the plan's stack and revisions by key (KT-734, KT-735)", async () => {
    const revising = mutate((p) => {
      (p as { stack?: unknown }).stack = { name: "Python, FastAPI and SQLite", source: "assumed" };
      p.children[1]!["revises"] = [{ ref: "api", why: "the form is closed until terms are entered" }];
    });
    const v = await validateUnitPlan(revising, PARENT, TERAFACTORY_ROOT);
    assert.ok(v.ok, JSON.stringify(v));
    assert.deepEqual(planNotes(v.plan, [{ ref: "api", key: "DEMO-50" }, { ref: "probe", key: "DEMO-51" }]), { stack: { name: "Python, FastAPI and SQLite", source: "assumed" }, revisions: [{ key: "DEMO-51", revises: "DEMO-50", why: "the form is closed until terms are entered" }] });
    assert.match((await problemsOf(mutate((p) => (p.children[0]!["revises"] = [{ ref: "probe", why: "later" }])))).join("\n"), /probe is not a story api depends on: a story revises only one built before it/);
    assert.match((await problemsOf(mutate((p) => ((p as { stack?: unknown }).stack = { name: "Go", source: "guessed" })))).join("\n"), /stack\/source/);
    assert.deepEqual(planNotes((await validateUnitPlan(mutate(() => undefined), PARENT, TERAFACTORY_ROOT) as { plan: UnitPlan }).plan, []), {}, "a plan with neither records neither");
  });

  it("takes the plan as the ticket's whatever parent it names, and numbers YAML read as text (ADR-097)", async () => {
    for (const parent of ["DEMO-41", 42, "#42"]) {
      const v = await validateUnitPlan(mutate((p) => ((p as { parent: unknown }).parent = parent)), PARENT, TERAFACTORY_ROOT);
      assert.equal(v.ok && v.plan.parent, PARENT, String(parent));
    }
    const numbered = await validateUnitPlan(mutate((p) => {
      (p.children[0] as unknown as { ref: unknown }).ref = 1;
      (p.children[1] as unknown as { depends_on?: unknown[] }).depends_on = [1];
    }), PARENT, TERAFACTORY_ROOT);
    assert.deepEqual(numbered.ok && [numbered.plan.children[0]!.ref, numbered.plan.children[1]!.depends_on], ["1", ["1"]]);
  });
});

describe("decomposeTicket — creation through the tracker", () => {
  it("creates nothing when the plan is rejected", async () => {
    const sink = new RecordingSink();
    await assert.rejects(
      decomposeTicket({ parentIdentifier: PARENT, doc: mutate((p) => (p.children[0]!["title"] = "TBD")), sink, terafactoryRoot: TERAFACTORY_ROOT }),
      (err: unknown) => err instanceof DecompositionRejectedError && err.failureMode === "unit_plan_invalid",
    );
    assert.deepEqual(sink.created, []);
  });

  it("creates dependencies before dependents, then the blocker links", async () => {
    const sink = new RecordingSink();
    const created = await decomposeTicket({ parentIdentifier: PARENT, doc: plan(), sink, terafactoryRoot: TERAFACTORY_ROOT });
    assert.deepEqual(created, [
      { ref: "api", key: "KEY-api" },
      { ref: "probe", key: "KEY-probe" },
    ]);
    assert.deepEqual(sink.links, [["KEY-probe", "KEY-api"]]);
  });

  it("starts every child once all are created and linked, dependencies first (a Jira child is not active on creation)", async () => {
    const sink = new RecordingSink();
    await decomposeTicket({ parentIdentifier: PARENT, doc: plan(), sink, terafactoryRoot: TERAFACTORY_ROOT });
    assert.deepEqual(sink.started, ["KEY-api", "KEY-probe"]);
  });

  it("a child that cannot be started halts with every child already created named", async () => {
    await assert.rejects(decomposeTicket({ parentIdentifier: PARENT, doc: plan(), sink: new RecordingSink(undefined, "KEY-probe"), terafactoryRoot: TERAFACTORY_ROOT }), (err: unknown) => {
      assert.ok(err instanceof TrackerWriteError);
      assert.deepEqual(err.created.map((c) => c.key), ["KEY-api", "KEY-probe"]);
      return true;
    });
  });

  it("a failed tracker write reports the children already created", async () => {
    await assert.rejects(decomposeTicket({ parentIdentifier: PARENT, doc: plan(), sink: new RecordingSink("probe"), terafactoryRoot: TERAFACTORY_ROOT }), (err: unknown) => {
      assert.ok(err instanceof TrackerWriteError);
      assert.equal(err.failureMode, "tracker_error");
      assert.deepEqual(err.created, [{ ref: "api", key: "KEY-api" }]);
      return true;
    });
  });

  it("round-trips through the shipped tracker=none adapter: child tickets carry criteria, predicted files and the blocker link", async () => {
    const consumerRoot = mkdtempSync(join(tmpdir(), "tera-decompose-"));
    try {
      writeFileSync(join(consumerRoot, "agentic.config.yaml"), "project:\n  name: test\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n");
      const planPath = join(consumerRoot, "unit-plan.yaml");
      writeFileSync(planPath, JSON.stringify(plan()));
      const sink = trackerChildSink({ trackerImpl: "none", projectKey: "DEMO", activeState: "Ready", repoRoot: consumerRoot, env: { ...process.env, TERA_ROOT: consumerRoot } });

      const created = await decomposeTicket({ parentIdentifier: PARENT, doc: readUnitPlan(planPath), sink, terafactoryRoot: TERAFACTORY_ROOT });

      assert.equal(created.length, 2);
      const issuesDir = join(consumerRoot, ".terafactory", "artifacts", "tracker", "issues");
      assert.equal(readdirSync(issuesDir).length, 2);
      const probeKey = created.find((c) => c.ref === "probe")!.key;
      const probe = parseYaml(readFileSync(join(issuesDir, `${probeKey}.yaml`), "utf8")) as { summary: string; description: string };
      assert.equal(probe.summary, "Wire the readiness probe to /health");
      assert.equal((parseYaml(readFileSync(join(issuesDir, `${probeKey}.yaml`), "utf8")) as { status?: string }).status, "Ready");
      assert.match(probe.description, /^Parent: DEMO-40/);
      assert.match(probe.description, /DEMO-40-AC2 \(should\): Given the deploy manifest, when the pod starts, then the readiness probe targets \/health\. Check: test\.unit/);
      const block = probe.description.split(`\`\`\`${UNIT_PLAN_BLOCK_FENCE}\n`)[1]!.split("\n```")[0]!;
      assert.deepEqual(JSON.parse(block).predicted_files, ["deploy/manifest.yaml"]);

      const linkFile = join(consumerRoot, ".terafactory", "artifacts", "tracker", "links", `${probeKey}.yaml`);
      assert.ok(existsSync(linkFile));
      assert.deepEqual(parseYaml(readFileSync(linkFile, "utf8")), [{ to: created.find((c) => c.ref === "api")!.key, type: "depends_on" }]);
    } finally {
      rmSync(consumerRoot, { recursive: true, force: true });
    }
  });

  it("renders a machine-readable block the loop can read the unit fields back from", () => {
    const text = renderChildDescription(plan().children[1]!, PARENT);
    const block = JSON.parse(text.split(`\`\`\`${UNIT_PLAN_BLOCK_FENCE}\n`)[1]!.split("\n```")[0]!);
    assert.deepEqual(block.risk, { level: "medium", dimensions: ["external"] });
    assert.equal(block.acceptance_criteria.length, 2);
  });
});
