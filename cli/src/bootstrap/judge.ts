// The outcome of a probe, decided deterministically from the project's own
// exit codes and reports (BOOT.1, docs/bootstrap-loop.md §6). Nothing here
// is an agent's opinion: a red base is `green_with_baseline` only when tests
// are shown to have run, and an environment that could not run them is never
// counted as a test failure.

import type { Recipe } from "./recipe.ts";
import { needsCredential } from "./classify.ts";
import type { ProbeResult, StepProbe, Verdict } from "./types.ts";

/** The steps that did not do their job: the environment's, or cut off. A failing test is not one. */
export function brokenSteps(probe: ProbeResult): StepProbe[] {
  return probe.workspaces.flatMap((w) => w.steps).filter((s) => (s.class === "environment" || s.class === "timeout") && s.step !== "holdout_canary");
}

/** What only a person can supply, read from the failing steps' output and the recipe's external variables. */
function blockersOf(recipe: Recipe, broken: readonly StepProbe[]): { name: string; why: string }[] {
  const out = new Map<string, string>();
  for (const step of broken) {
    for (const [name, spec] of Object.entries(recipe.env)) {
      if (spec.kind === "external" && new RegExp(`\\b${name}\\b`).test(step.output_tail)) out.set(name, spec.why ?? `${name} is needed to ${step.step} ${step.workspace === "." ? "the project" : step.workspace}; it is a value only a person has`);
    }
    if (needsCredential(step.output_tail)) out.set("private_dependency_credentials", `${step.step} in ${step.workspace} reached a private registry or repository that wants credentials`);
  }
  return [...out].map(([name, why]) => ({ name, why }));
}

export function judge(recipe: Recipe, probe: ProbeResult): Verdict {
  const reasons: string[] = [];
  const steps = probe.workspaces.flatMap((w) => w.steps);
  const ran = steps.filter((s) => s.class !== "skipped");
  if (recipe.workspaces.length === 0) return { outcome: "unconverged", reasons: ["no workspace was found to run: no manifest, build file or command is known"], blockers: [], broken: [] };
  if (ran.length === 0) return { outcome: "unconverged", reasons: ["no install, build or test command is known for any workspace"], blockers: [], broken: [] };

  const broken = brokenSteps(probe);
  for (const s of broken) {
    reasons.push(`${s.step} in ${s.workspace} ${s.class === "timeout" ? "ran out of time" : "could not run"}${s.signature ? `: ${s.signature}` : ""}`);
  }
  for (const f of probe.services_failed) reasons.push(`service ${f.name} did not start: ${f.detail}`);
  if (broken.length > 0) {
    const blockers = blockersOf(recipe, broken);
    // Every broken step is explained by something only a person can supply.
    const explained = blockers.length > 0 && broken.every((s) => blockersOf(recipe, [s]).length > 0);
    return { outcome: explained ? "needs_input" : "unconverged", reasons, blockers, broken };
  }
  // A sample cut at its limit while tests were running: the environment works, the whole suite was not run.
  for (const s of ran.filter((x) => x.class === "unfinished")) reasons.push(`tests in ${s.workspace} were sampled: ${s.signature ?? "they did not finish"}`);
  const failing = ran.filter((s) => s.class === "tests_failed");
  if (failing.length > 0) {
    for (const s of failing) reasons.push(`${s.tests?.failed ?? "some"} tests fail on the base in ${s.workspace}`);
    return { outcome: "green_with_baseline", reasons, blockers: [], broken: [] };
  }
  return { outcome: "green", reasons, blockers: [], broken: [] };
}
