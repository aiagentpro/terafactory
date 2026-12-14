// What the environment's state is, in words a person can act on (BOOT.8):
// read from the newest bootstrap's own end as well as the recipe in force and
// the kept baseline, so a person is never told "not proven yet" after a run,
// and a run that stopped short names each thing only a person can supply
// (FR-BOOT-06). Shared by the floor and the terminal; pure, so it is tested
// as a table.

import { extensions } from "../extension/registry.ts";
import type { BootstrapBaseline } from "./baseline.ts";
import type { BootstrapLive, BootstrapRunState, LiveFinished } from "./stream.ts";

export interface ReadinessInput {
  readonly run: BootstrapRunState;
  readonly live: BootstrapLive | null;
  readonly recipe: { readonly present: boolean; readonly digest: string | null };
  readonly baseline: BootstrapBaseline | null;
  readonly baseline_current: boolean | null;
  /** The default branch, by name. */
  readonly base: string;
}

/** How the state reads at a glance: proven, proven but not in force, stopped short, blocked on a person, running, or not run. */
export type ReadinessTone = "proven" | "pending" | "partial" | "blocked" | "running" | "none";

export interface Readiness {
  readonly tone: ReadinessTone;
  readonly headline: string;
  readonly detail?: string;
  /** One named ask per thing only a person can supply. */
  readonly asks: readonly { readonly name: string; readonly why: string }[];
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** What the repository's own CI showed, as a sentence to put beside the proof; null when it could not be read. */
export function ciWords(ci: NonNullable<LiveFinished["ci"]> | undefined, base: string): string | null {
  if (!ci || ci.state !== "read") return null;
  const sha = (ci.commit ?? "").slice(0, 7);
  const failing = ci.failing ?? 0;
  if (failing === 0) return `Your CI is green on ${base}${sha ? ` at ${sha}` : ""}: the whole suite passes there (${plural(ci.passing ?? 0, "check")}).`;
  return `${plural(failing, "check")} of your CI fail${failing === 1 ? "s" : ""} on ${base}${sha ? ` at ${sha}` : ""}${ci.failing_names && ci.failing_names.length > 0 ? `: ${ci.failing_names.slice(0, 3).join(", ")}${failing > 3 ? ", …" : ""}` : ""}. They are listed below as defects of the project.`;
}

function provenWords(b: { readonly tests_ran: boolean; readonly total: number; readonly failing: number; readonly flaky: number; readonly partial?: boolean }, base: string, outcome: string): { headline: string; detail?: string } {
  // Tests were cut at the sample limit: it works, and the whole suite is the CI's to run.
  if (b.partial) return { headline: `Proven in part: it installs, builds and starts its tests on ${base}`, detail: "Its tests were run as a sample and cut off at the limit, so the whole suite was not run here. Each ticket is checked against your CI's full run of the same commit." };
  if (!b.tests_ran) return { headline: "It installs and builds, but no test ran", detail: "Nothing can show that a change keeps the project's behavior until it has tests; the findings below say how to add them." };
  if (outcome === "green_with_baseline" || b.failing > 0) {
    return { headline: `Proven: it installs, builds and runs ${b.total > 0 ? `its ${plural(b.total, "test")}` : "its tests"} on ${base}`, detail: `${plural(b.failing, "test")} already fail on ${base}. They are recorded as its baseline, so a change is judged on what it breaks, not on what was broken before it.${b.flaky > 0 ? ` ${plural(b.flaky, "test")} gave different answers on the same commit and are marked flaky.` : ""}` };
  }
  return { headline: `Proven: it installs, builds and ${b.total > 0 ? `its ${plural(b.total, "test")} pass` : "its tests pass"} on ${base}`, ...(b.flaky > 0 ? { detail: `${plural(b.flaky, "test")} gave different answers on the same commit and are marked flaky, never failing.` } : {}) };
}

const baselineCounts = (b: BootstrapBaseline): { tests_ran: boolean; total: number; failing: number; flaky: number; partial?: boolean } => ({
  tests_ran: b.tests_ran,
  ...(b.tests_partial ? { partial: true } : {}),
  total: b.workspaces.reduce((n, w) => n + (w.tests?.total ?? 0), 0),
  failing: b.failing_tests.length,
  flaky: b.flaky_tests.length,
});

export function readiness(v: ReadinessInput): Readiness {
  if (v.run.state === "queued") return { tone: "running", headline: "Proving the environment: waiting for a worker to start it", detail: "It runs in your organization's sandbox on terafactory's workers; this page follows it as soon as one starts.", asks: [] };
  if (v.run.state === "running") {
    const phase = v.live?.phase;
    // A person is never held on this page: the proof runs on its own and says here when it is ready.
    const doing = phase === "repairing" ? "repairing the recipe" : phase === "flaky_check" ? "running the tests a second time to find flaky ones" : phase === "canary" ? "proving the holdout runners" : phase === "build_check" ? "building the services that have no tests" : phase === "recording" ? "recording what it proved" : "running the project's install, build and tests";
    return { tone: "running", headline: `Proving the environment: ${doing}`, asks: [] };
  }
  const f = v.live?.finished ?? null;
  if (f?.state === "failed") return { tone: "blocked", headline: "The last bootstrap could not run", detail: f.detail ?? v.run.detail ?? "it ended before it finished", asks: [] };
  if (!f && v.run.state === "failed") return { tone: "blocked", headline: "The last bootstrap did not finish", detail: v.run.detail ?? "its process ended before it finished", asks: [] };

  if (f?.outcome === "needs_input") {
    const asks = v.live?.unconverged?.blockers ?? [];
    return { tone: "blocked", headline: `It needs ${asks.length > 0 ? plural(asks.length, "thing") : "something"} only you can provide`, detail: "Everything else ran. Provide each of these as a named variable in Connections (never in the repository), then prove it again.", asks };
  }
  if (f?.outcome === "empty") {
    return { tone: "partial", headline: "Nothing to prove yet: the repository has no code", detail: "Describe what to build on the board: the first story planned from it, the walking skeleton, adds an application that builds and runs its tests. Prove the environment again once it merges.", asks: [] };
  }
  const own = extensions.setup()?.readiness?.(v);
  if (own) return own;
  if (f?.outcome === "unconverged") {
    const u = v.live?.unconverged;
    const repairs = v.live?.repairs.filter((r) => r.status === "applied").length ?? 0;
    return {
      tone: "partial",
      headline: "Not proven yet: the project's own commands did not all succeed",
      detail: [u?.detail ? `It stopped because ${u.detail}.` : undefined, repairs > 0 ? `It made ${plural(repairs, "repair")} on the way.` : undefined, "Certification still runs the checks that can run; the rest are not assessed until this is fixed."].filter(Boolean).join(" "),
      asks: u?.blockers ?? [],
    };
  }

  const digest = v.live?.converged?.recipe_digest ?? null;
  if (f && (f.outcome === "green" || f.outcome === "green_with_baseline") && f.baseline) {
    const proven = provenWords(f.baseline, v.base, f.outcome);
    // The tests were sampled or not, the repository's own CI ran the whole suite: its result goes beside the proof.
    const ci = ciWords(f.ci, v.base);
    const words = ci ? { ...proven, detail: [proven.detail, ci].filter(Boolean).join(" ") } : proven;
    if (v.recipe.present && digest !== null && v.recipe.digest === digest) return { tone: "proven", ...words, asks: [] };
    if (f.persisted?.committed) return { tone: "pending", headline: `${words.headline}. The recipe is waiting for review`, detail: "It is on the policy branch as a pull request; once it is merged, every ticket starts from this environment.", asks: [] };
    return { tone: "pending", headline: `${words.headline}. The recipe is not recorded yet`, detail: "Record it for review so every ticket starts from the environment this run proved.", asks: [] };
  }

  if (v.recipe.present) {
    if (v.baseline === null) return { tone: "pending", headline: "A recipe is recorded, but this machine has no proof of it", detail: "Prove it again to record the baseline of the default branch here.", asks: [] };
    if (v.baseline_current === false) return { tone: "pending", headline: `${v.base} or the recipe has changed since the last proof`, detail: "Prove it again so tickets are compared with the default branch as it is now.", asks: [] };
    return { tone: "proven", ...provenWords(baselineCounts(v.baseline), v.base, v.baseline.outcome), asks: [] };
  }
  return { tone: "none", headline: "Not proven yet", detail: "terafactory has read this repository's files but has not run its install, build and tests.", asks: [] };
}
