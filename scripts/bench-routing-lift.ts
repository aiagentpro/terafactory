// The routing-lift benchmark (H10, FR-ROUTE-01, design.md §11.8):
// the same reference corpus run through the real loop three ways — a fixed
// default agent, the other agent fixed, and harness: auto choosing between
// them — reporting cost per certified change and how many changes certified
// for each. The agents are scripted: each has a stated cost per attempt and,
// per kind of work, the attempt on which it produces a passing change (or
// never). Everything else is the product: tracker, worktrees, gates,
// certifier, provenance, telemetry and routing. So the report measures what
// routing does with outcomes like these, not how good any real agent is.
//
//   node --import tsx scripts/bench-routing-lift.ts [--per-kind N]   → docs/benchmarks/routing-lift.md

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { runOnce } from "../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../cli/src/harness/harness-client.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROJECT = join(REPO_ROOT, "tests", "fixtures", "loop", "certifiable");

export interface ScriptedAgent {
  readonly usdPerAttempt: number;
  /** Kind of work → the attempt whose change passes the gate; null: never within the attempt limit. */
  readonly passesOn: Readonly<Record<string, number | null>>;
}

export interface Corpus {
  readonly kinds: readonly string[];
  readonly perKind: number;
  readonly agents: Readonly<Record<"codex" | "claude-code", ScriptedAgent>>;
  /** The fixed default a team would otherwise run, and the policy order routing breaks ties with. */
  readonly defaultAgent: "codex" | "claude-code";
}

// The published corpus: one agent cheap and good at two kinds of work and unable to finish the third, the other dearer and reliable everywhere.
export const REFERENCE_CORPUS: Corpus = {
  kinds: ["docs", "api", "ui"],
  perKind: 10,
  agents: {
    codex: { usdPerAttempt: 0.2, passesOn: { docs: 1, api: 2, ui: null } },
    "claude-code": { usdPerAttempt: 0.8, passesOn: { docs: 1, api: 1, ui: 1 } },
  },
  defaultAgent: "codex",
};

export interface Arm {
  readonly name: string;
  readonly units: number;
  readonly certified: number;
  readonly usd: number;
  /** Null when nothing certified. */
  readonly costPerCertified: number | null;
  readonly byAgent: Readonly<Record<string, number>>;
}

function scripted(corpus: Corpus, agent: "codex" | "claude-code", kindOf: (unit: string) => string, ledger: { usd: number; byAgent: Record<string, number> }): HarnessClient {
  const none = new NoneHarnessClient();
  const s = corpus.agents[agent];
  const state = new Map<string, { unit: string; worktree: string; attempt: number }>();
  const turn = async (sessionId: string, result: () => ReturnType<NoneHarnessClient["run"]>) => {
    const st = state.get(sessionId)!;
    st.attempt += 1;
    const passOn = s.passesOn[kindOf(st.unit)] ?? null;
    writeFileSync(join(st.worktree, "built.txt"), passOn !== null && st.attempt >= passOn ? "ok\n" : `attempt ${st.attempt}\n`);
    ledger.usd += s.usdPerAttempt;
    ledger.byAgent[agent] = (ledger.byAgent[agent] ?? 0) + 1;
    return { ...(await result()), agent, cost: { tokens_in: 0, tokens_out: 0, usd: s.usdPerAttempt } };
  };
  return {
    run: async (unit, worktree, promptPath, digest) => {
      const id = `${agent}-${unit}`;
      state.set(id, { unit, worktree, attempt: 0 });
      const r = await turn(id, () => none.run(unit, worktree, promptPath, digest));
      return { ...r, session_id: id };
    },
    resume: async (id, promptPath) => ({ ...(await turn(id, () => none.resume(id, promptPath))), session_id: id }),
    stop: (id) => none.stop(id),
    events: (id) => none.events(id),
  };
}

/** One arm: a fresh copy of the reference project, the corpus as tickets, one pass of the loop. */
export async function runArm(corpus: Corpus, name: string, harness: "codex" | "claude-code" | "auto"): Promise<Arm> {
  const root = mkdtempSync(join(tmpdir(), "tera-routing-lift-"));
  try {
    cpSync(PROJECT, root, { recursive: true });
    const tickets = Array.from({ length: corpus.perKind }, (_, i) => corpus.kinds.map((k, j) => ({ key: `BEN-${i * corpus.kinds.length + j + 1}`, kind: k }))).flat();
    const kindOf = new Map(tickets.map((t) => [t.key, t.kind]));
    writeFileSync(join(root, "kanban.md"), `## Ready\n${tickets.map((t) => `- [${t.key}] ${t.kind} change #${t.kind}`).join("\n")}\n\n## Done\n`);
    const order = [corpus.defaultAgent, ...Object.keys(corpus.agents).filter((a) => a !== corpus.defaultAgent)];
    writeFileSync(join(root, "agentic.config.yaml"), readFileSync(join(root, "agentic.config.yaml"), "utf8")
      // The benchmark measures where building goes; inspection (on by default, ADR-083) is off so the arms differ only in their builder.
      .replace("  harness: none\n", `  harness: ${harness}\n  stations:\n    schema_version: 1\n    inspector:\n      harness: none\n`).replace("  max_attempts: 2\n", "  max_attempts: 3\n")
      + `routing:\n  candidates: [${order.join(", ")}]\n  ticket_classes:\n${corpus.kinds.map((k) => `    - { name: ${k}, labels: [${k}] }`).join("\n")}\n`);
    writeFileSync(join(root, ".gitignore"), ".terafactory/\n");
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=bench", "-c", "user.email=bench@example.test", "commit", "-qm", "corpus"]]) spawnSync("git", args, { cwd: root });
    const ledger = { usd: 0, byAgent: {} as Record<string, number> };
    const agents = { codex: scripted(corpus, "codex", (u) => kindOf.get(u)!, ledger), "claude-code": scripted(corpus, "claude-code", (u) => kindOf.get(u)!, ledger) };
    const { dispatched } = await runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT, agents });
    const certified = dispatched.filter((d) => d.kind === "verifying" && d.certification.kind === "decided" && d.certification.verdict === "CERTIFIED").length;
    const usd = Math.round(ledger.usd * 100) / 100;
    return { name, units: tickets.length, certified, usd, costPerCertified: certified === 0 ? null : Math.round((usd / certified) * 1000) / 1000, byAgent: ledger.byAgent };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function runRoutingLift(corpus: Corpus): Promise<readonly Arm[]> {
  const other = corpus.defaultAgent === "codex" ? "claude-code" : "codex";
  return [
    await runArm(corpus, `Fixed default (${corpus.defaultAgent})`, corpus.defaultAgent),
    await runArm(corpus, `Fixed (${other})`, other),
    await runArm(corpus, "harness: auto", "auto"),
  ];
}

const money = (x: number | null): string => (x === null ? "none certified" : `$${x.toFixed(3)}`);

export function renderReport(corpus: Corpus, arms: readonly Arm[]): string {
  const [fixed, , auto] = arms;
  const lift = fixed!.costPerCertified !== null && auto!.costPerCertified !== null ? Math.round((1 - auto!.costPerCertified / fixed!.costPerCertified) * 1000) / 10 : null;
  return [
    "# Routing lift: harness: auto against a fixed agent",
    "",
    "Generated by `node --import tsx scripts/bench-routing-lift.ts`. Regenerate after any change to routing, telemetry or the loop.",
    "",
    "**What this measures.** The reference corpus below, run through the real loop — tracker, worktrees, the required gate, the certifier, provenance, outcome telemetry and routing — once per arm, from an empty history. The agents are **scripted**: each has a stated cost per attempt and, per kind of work, the attempt on which its change passes the gate. So this shows what routing does with outcomes like these. It is not a measurement of any real agent's quality or price; a real-agent run needs the same corpus with real agents configured, and their accounts.",
    "",
    `## Corpus: ${corpus.perKind * corpus.kinds.length} tickets, ${corpus.perKind} each of ${corpus.kinds.join(", ")}, interleaved; at most 3 attempts per ticket`,
    "",
    `| Agent | Cost per attempt | ${corpus.kinds.map((k) => `Passes ${k} on attempt`).join(" | ")} |`,
    `|---|---|${corpus.kinds.map(() => "---").join("|")}|`,
    ...Object.entries(corpus.agents).map(([a, s]) => `| ${a} | $${s.usdPerAttempt.toFixed(2)} | ${corpus.kinds.map((k) => (s.passesOn[k] === null ? "never" : String(s.passesOn[k]))).join(" | ")} |`),
    "",
    "## Result",
    "",
    "| Arm | Certified | Spent | Cost per certified change | Attempts by agent |",
    "|---|---|---|---|---|",
    ...arms.map((a) => `| ${a.name} | ${a.certified} of ${a.units} | $${a.usd.toFixed(2)} | ${money(a.costPerCertified)} | ${Object.entries(a.byAgent).sort().map(([k, v]) => `${k} ${v}`).join(", ")} |`),
    "",
    lift === null ? "No lift can be stated: an arm certified nothing." : `harness: auto certified ${auto!.certified} of ${auto!.units} at ${money(auto!.costPerCertified)} per certified change: ${Math.abs(lift)}% ${lift >= 0 ? "less" : "more"} than the fixed default's ${money(fixed!.costPerCertified)}, which certified ${fixed!.certified}.`,
    "",
    "Routing starts with no record, so the candidates take turns on each kind of work until each has `routing.min_samples` units of it (exploration); from then on it routes on the record: the cheapest agent that reliably certifies the kind, else the best record. Exploration spends units on the agent that cannot do a kind so that every agent earns a record; `routing.explore: false` skips it and routes on whatever record there is.",
    "",
  ].join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--per-kind");
  const corpus = i > 0 ? { ...REFERENCE_CORPUS, perKind: Number(process.argv[i + 1]) } : REFERENCE_CORPUS;
  const arms = await runRoutingLift(corpus);
  const out = join(REPO_ROOT, "docs", "benchmarks", "routing-lift.md");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, renderReport(corpus, arms));
  process.stdout.write(`${out}\n`);
}
