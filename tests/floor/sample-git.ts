// A real git repository with units, a merge queue and certificates, for the
// Git view and Search tests: a person's commit, three agent commits merged
// to main (certified, held, self-certified), a release branch, and a unit
// branch with work not merged yet.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { writeSampleCertificate } from "./sample-records.ts";

const W = { kind: "system" as const, component: "scheduler" };

export interface Repo {
  readonly root: string;
  readonly base: string;
  readonly agentCommit: string;
  readonly certified: string;
  readonly held: string;
  readonly selfCertified: string;
}

export function gitFloorRepo(): Repo {
  const root = mkdtempSync(join(tmpdir(), "tera-git-"));
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const commit = (file: string, text: string, msg: string, author = "Sam Person <sam@example.test>"): string => {
    writeFileSync(join(root, file), text);
    git("add", file);
    git("-c", "user.email=x@y", "-c", "user.name=x", "commit", "-q", "--author", author, "-m", msg);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  const base = commit("README.md", "hello\n", "Start the project");
  const certified = commit("a.ts", "export const a = 1;\n", "KT-2: add a", "codex <codex@agents>");
  const held = commit("b.ts", "export const b = 1;\n", "KT-3: add b", "codex <codex@agents>");
  const selfCertified = commit("c.ts", "export const c = 1;\n", "KT-4: add c", "claude <claude@agents>");
  git("branch", "release/1.0");
  git("checkout", "-q", "-b", "tera/KT-1");
  const agentCommit = commit("d.ts", "export const d = 1;\n", "KT-1: add d", "codex <codex@agents>");
  git("checkout", "-q", "main");

  const runs = join(root, ".terafactory", "runtime", "runs");
  mkdirSync(runs, { recursive: true });
  const unit = (id: string, commitSha: string | null, agent: string, queue?: number): void => {
    const r = RunRegistry.create(join(runs, `RUN-${id}`), `tracker:jira:${id}`, W, undefined, { runId: `RUN-${id}` });
    r.transitionUnit(id, "planned", W);
    r.transitionUnit(id, "building", W);
    r.recordAttempt(id, { exitCode: 0, terminalState: "turn_complete", durationMs: 1000 }, { kind: "harness", component: agent });
    if (commitSha) r.recordUnitEvent(id, "merge.merged", { commit: commitSha }, { kind: "system", component: "merge_queue" });
    if (queue !== undefined) r.recordUnitEvent(id, "merge.queued", { rank: queue }, { kind: "system", component: "merge_queue" });
  };
  unit("KT-1", null, "codex", 1);
  unit("KT-2", certified, "codex");
  unit("KT-3", held, "codex");
  unit("KT-4", selfCertified, "claude-code");
  RunRegistry.resume(join(runs, "RUN-KT-1")).recordRunEvent("intake.relationship_changed", { requester: "priya", assignees: [] }, { kind: "system", component: "intake" });
  writeSampleCertificate(root, { id: "cert-kan-2", commit: certified });
  writeSampleCertificate(root, { id: "cert-kan-3", commit: held, verdict: "NOT_CERTIFIED", gates: [["unit", "FAIL"]] });
  writeSampleCertificate(root, { id: "cert-kan-4", commit: selfCertified, mode: "self_certified" });
  return { root, base, agentCommit, certified, held, selfCertified };
}

