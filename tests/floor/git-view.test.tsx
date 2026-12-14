// W6-FLOOR-012: the Git view. Branches and worktrees, the merge
// queue, commits with their proof, and a read-only commit detail whose diff
// follows the diff_and_files grant. Real git repositories throughout.
// docs/design.md §13.7 Git; FR-FLOOR-03, FR-PROV-02.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { buildGitView, COMMIT_LIMIT } from "../../cli/src/floor/git-view.ts";
import type { GitView } from "../../cli/src/floor/git-view.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { GitBody, CommitPanel, fileTree, filePatch, proofLabel } from "../../floor-client/src/components/GitPage.tsx";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";
import { gitFloorRepo as repo, type Repo } from "./sample-git.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

const members: { id: string; roles: Persona[] }[] = [
  { id: "op", roles: ["admin", "engineering_lead"] }, { id: "priya", roles: ["stakeholder"] }, { id: "mgr", roles: ["executive"] }, { id: "stranger", roles: ["stakeholder"] },
];

describe("Git view", () => {
  let r: Repo;
  let floor: TestFloor;
  before(async () => {
    r = repo();
    floor = await startFloor(r.root, { provider: "local", membership: { source: "static", static: members } }, {
      context: { project: { name: "demo", defaultBranch: "main", trackers: ["jira"] }, workflowDigest: () => null, policy: async () => ({ digest: "sha256:0", document: {} }) },
    });
  });
  after(async () => {
    await floor.close();
    rmSync(r.root, { recursive: true, force: true });
  });

  it("shows the operator branches, the merge queue and every commit with its proof", async () => {
    await floor.signIn("op");
    const g = JSON.parse((await floor.call("/api/git")).body) as GitView;
    assert.equal(g.summary.branch, "main");
    assert.equal(g.summary.sync, null, "no upstream: said, not guessed");
    assert.deepEqual(g.branches.map((b) => [b.name, b.kind]), [["main", "default"], ["release/1.0", "release"], ["tera/KT-1", "unit"]]);
    const unitBranch = g.branches[2]!;
    assert.deepEqual([unitBranch.unit_id, unitBranch.agent, unitBranch.attempts, unitBranch.worktree], ["KT-1", "codex", 1, null]);
    assert.deepEqual(g.merge_queue, [{ unit_id: "KT-1", rank: 1, state: "queued" }]);
    const bySha = new Map(g.commits.map((c) => [c.sha, c]));
    assert.deepEqual(bySha.get(r.certified)!.proof, { kind: "certified", certificate_id: "cert-kan-2" });
    assert.deepEqual(bySha.get(r.held)!.proof, { kind: "held", certificate_id: "cert-kan-3" });
    assert.deepEqual(bySha.get(r.selfCertified)!.proof, { kind: "self_certified", certificate_id: "cert-kan-4", label: "self-certified" });
    assert.deepEqual(bySha.get(r.agentCommit)!.proof, { kind: "partial", certificate_id: null }, "an agent's commit with no record yet");
    assert.deepEqual(bySha.get(r.base)!.proof, { kind: "no_agent" });
    assert.deepEqual(bySha.get(r.base)!.author, { kind: "person", name: "Sam Person" });
    assert.deepEqual(bySha.get(r.selfCertified)!.author, { kind: "agent", agent: "claude-code" });
  });

  it("gives a commit's provenance line, certificate and read-only diff", async () => {
    await floor.signIn("op");
    const d = JSON.parse((await floor.call(`/api/git/commits/${r.certified.slice(0, 10)}`)).body);
    assert.equal(d.sha, r.certified);
    assert.equal(d.unit_id, "KT-2");
    assert.equal(d.attempts, 1);
    assert.equal(d.certificate_path, `.terafactory/certificates/${r.certified}/cert-kan-2.json`);
    assert.equal(d.diff.status, "available");
    assert.deepEqual(d.diff.files, [{ path: "a.ts", added: 1, removed: 0 }]);
    assert.match(d.diff.patch, /\+export const a = 1;/);
    assert.equal((await floor.call("/api/git/commits/zzzz")).status, 404);
    assert.equal((await floor.call(`/api/git/commits/${"0".repeat(40)}`)).status, 404);
  });

  it("shows a requester only their unit's branch and commits, with the diff hidden for their role", async () => {
    await floor.signIn("priya");
    const g = JSON.parse((await floor.call("/api/git")).body) as GitView;
    assert.deepEqual(g.commits.map((c) => c.unit_id), ["KT-1"], "commits of other units and of no unit are not sent");
    assert.deepEqual(g.branches.map((b) => b.name), ["main", "release/1.0", "tera/KT-1"]);
    const d = JSON.parse((await floor.call(`/api/git/commits/${r.agentCommit}`)).body);
    assert.deepEqual(d.diff, { status: "withheld" });
    assert.equal((await floor.call(`/api/git/commits/${r.certified}`)).status, 403);
    assert.equal((await floor.call(`/api/git/commits/${r.base}`)).status, 403, "a commit of no unit needs the diff grant");
  });

  it("refuses the Git view to someone who sees nothing on the floor", async () => {
    await floor.signIn("stranger");
    assert.equal((await floor.call("/api/git")).status, 403);
  });

  it("says when older commits are left out", () => {
    const lines = Array.from({ length: COMMIT_LIMIT + 1 }, (_, i) => `${i.toString(16).padStart(40, "0")}\x1frefs/heads/main\x1fSam\x1f2026-09-26T10:00:00Z\x1fcommit ${i}`).join("\n");
    const fake = (args: readonly string[]): string => {
      if (args[0] === "for-each-ref") return `main\x1f${"1".repeat(40)}\n`;
      if (args[0] === "log") return lines;
      throw new Error("not in this fake");
    };
    const empty = projectFactoryState([], { now: new Date() });
    const g = buildGitView({ consumerRoot: mkdtempSync(join(tmpdir(), "tera-git-fake-")), defaultBranch: "main", state: empty, roles: ["admin", "engineering_lead"], subjectOf: () => ({}), git: fake });
    assert.equal(g.commits.length, COMMIT_LIMIT);
    assert.equal(g.truncated, true);
  });
});

describe("Git view rendering", () => {
  const view = (over: Partial<GitView> = {}): GitView => ({
    summary: { branch: "main", head: "a".repeat(40), sync: { ahead: 0, behind: 2, upstream: "origin/main" }, worktrees: 1 },
    merge_queue: [], branches: [{ name: "main", kind: "default", head: "a".repeat(40) }], remotes: [],
    commits: [{ sha: "b".repeat(40), subject: "Fix it", author: { kind: "person", name: "sam" }, at: "2026-09-26T10:00:00Z", ref: "main", unit_id: null, proof: { kind: "no_agent" } }],
    truncated: false, ...over,
  });

  it("states the sync state and an empty merge queue, and offers no git controls", () => {
    const html = renderToString(<GitBody git={view()} now={Date.parse("2026-09-26T12:00:00Z")} selected={null} onSelect={() => undefined} commit={null} />);
    assert.match(html, /0 ahead, 2 behind origin\/main/);
    assert.match(html, /1 worktree open, all under \.terafactory\/runtime\/worktrees/);
    assert.match(html, /Units being built[\s\S]*No unit branch you may see[\s\S]*Remotes[\s\S]*No remote branches/);
    assert.match(html, /Choose a commit to see who made it/);
    assert.match(html, /Nothing is queued to merge\./);
    assert.match(html, /No agent/);
    assert.match(html, /2h ago/);
    const buttons = [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, " "));
    for (const b of buttons) assert.doesNotMatch(b, /\b(push|merge|rebase|revert|delete|create branch)\b/i, b);
  });

  it("names each proof in words, not colour alone", () => {
    assert.equal(proofLabel({ kind: "certified", certificate_id: "cert-1" }).word, "Certified cert-1");
    assert.equal(proofLabel({ kind: "self_certified", certificate_id: "c", label: "self-certified" }).word, "Self-certified");
    assert.equal(proofLabel({ kind: "partial", certificate_id: null }).word, "Partial record");
    assert.equal(proofLabel({ kind: "no_agent" }).word, "No agent");
    assert.equal(proofLabel({ kind: "held", certificate_id: "c" }).word, "Held");
  });

  it("reads Hidden for your role for a withheld diff, and links the signed record", () => {
    const html = renderToString(<CommitPanel result={{ kind: "ok", detail: {
      sha: "c".repeat(40), subject: "KT-1: add d", body: "", author: { kind: "agent", agent: "codex" }, at: "2026-09-26T10:00:00Z", unit_id: "KT-1", attempts: 2,
      policy_digest: null, checks: null, people: { requester: "priya", assignees: [] }, proof: { kind: "certified", certificate_id: "cert-9" }, certificate_path: null, pr: { number: 12, url: "https://github.com/o/r/pull/12" }, diff: { status: "withheld" },
    } }} />);
    assert.match(html, /Diff hidden for your role\./);
    assert.match(html, /href="\/records\/cert-9"/);
    assert.match(html, /checks hidden for your role/);
    assert.match(html, /asked by priya/);
  });
});

describe("Git view layout (canvas Git)", () => {
  it("flows the merge queue into the default branch and lists remotes", () => {
    const html = renderToString(<GitBody git={{
      summary: { branch: "main", head: null, sync: { ahead: 0, behind: 0, upstream: "origin/main" }, worktrees: 2 },
      merge_queue: [{ unit_id: "KT-1", rank: 1, state: "rebased" }, { unit_id: "KT-2", rank: 2, state: "queued" }],
      branches: [{ name: "main", kind: "default", head: null }, { name: "tera/KT-1", kind: "unit", head: null, unit_id: "KT-1", agent: "codex", attempts: 2, worktree: "/r/.terafactory/runtime/worktrees/KT-1" }],
      remotes: [{ name: "origin/main", head: "a".repeat(40) }], commits: [], truncated: false,
    }} now={Date.now()} selected={null} onSelect={() => undefined} commit={null} project="demo" />);
    assert.match(html, /In sync with origin\/main/);
    assert.match(html, /KT-1[\s\S]*Checks running[\s\S]*KT-2[\s\S]*Waiting[\s\S]*class="queue__target mono">main</);
    assert.match(html, /tera\/KT-1[\s\S]*codex, attempt 2/);
    assert.match(html, /origin\/main/);
    assert.match(html, /class="topbar__project">demo/);
  });

  it("groups changed files into a tree and shows one file's part of the patch", () => {
    const tree = fileTree([{ path: "src/pricing/cache.ts", added: 9, removed: 2 }, { path: "src/lib/ttl.ts", added: 41, removed: 0 }, { path: "README.md", added: 1, removed: 1 }]);
    assert.deepEqual(tree.map((n) => [n.label, n.depth, n.file !== undefined]), [["README.md", 0, true], ["src", 0, false], ["lib", 1, false], ["ttl.ts", 2, true], ["pricing", 1, false], ["cache.ts", 2, true]]);
    const patch = "diff --git a/a.ts b/a.ts\n+a\ndiff --git a/b.ts b/b.ts\n+b\n";
    assert.equal(filePatch(patch, "b.ts"), "diff --git a/b.ts b/b.ts\n+b\n");
    assert.equal(filePatch(patch, "nope.ts"), "");
  });
});
