// a policy change made on the floor is committed on a
// tera/policy-<time> branch, never on the default branch itself; with a
// remote it is pushed and offered as a pull request (reused while it is
// open), and the floor knows it is pending until the remote holds it; without
// a remote it is merged into the default branch at once. once
// merged, the checkout returns to the default branch and catches up. A real
// bare origin and a fake gh for the pull request.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { canCommitPolicy, commitPolicy } from "../../cli/src/services/config-commit.ts";
import { policyRefresher, policyStatus, publishPolicy, readPolicyPrChecks, syncBase } from "../../cli/src/services/policy-publish.ts";
import { publicationText } from "../../floor-client/src/api.ts";

const WHO = { id: "priya", roles: ["admin" as const, "engineering_lead" as const] };
const FAKE_BIN = resolve(import.meta.dirname, "../adapters/fixtures/fake-bin");
const CONFIG = (host: string) => `project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: ${host}\n`;
const BRANCH = "tera/policy-20260929-101112";
const AT = () => new Date("2026-09-29T10:11:12Z");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });
const head = (cwd: string, ref = "HEAD") => git(cwd, "rev-parse", ref).stdout.trim();
const branchOf = (cwd: string) => git(cwd, "branch", "--show-current").stdout.trim();

/** A clone of a bare origin on main, the checkout on main. */
function repo(host = "github"): { root: string; clone: string; origin: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-policy-"));
  const seed = join(root, "seed");
  const origin = join(root, "origin.git");
  const clone = join(root, "clone");
  git(root, "init", "-q", "-b", "main", seed);
  git(seed, "config", "user.name", "CI");
  git(seed, "config", "user.email", "ci@test");
  writeFileSync(join(seed, "agentic.config.yaml"), CONFIG(host));
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "policy");
  git(root, "clone", "-q", "--bare", seed, origin);
  git(root, "clone", "-q", origin, clone);
  git(clone, "config", "user.name", "CI");
  git(clone, "config", "user.email", "ci@test");
  return { root, clone, origin, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** A settings save as the floor makes it: the file written, then committed as a policy change. */
function save(clone: string, attempts: number, host = "github", now = AT): boolean {
  writeFileSync(join(clone, "agentic.config.yaml"), `${CONFIG(host)}factory:\n  max_attempts: ${attempts}\n`);
  return commitPolicy(clone, ["agentic.config.yaml"], "Change factory settings: max_attempts (terafactory floor)", WHO, now);
}

/** A policy change committed on main by hand, as before terafactory branched them. */
function byHand(clone: string): void {
  writeFileSync(join(clone, "agentic.config.yaml"), `${CONFIG("github")}factory:\n  max_attempts: 5\n`);
  git(clone, "commit", "-qam", "by hand");
}

function ghEnv(root: string): { env: NodeJS.ProcessEnv; log: string } {
  const log = join(root, "gh.log");
  const routes = join(root, "gh-routes.json");
  writeFileSync(log, "");
  writeFileSync(routes, JSON.stringify([{ match: "pr create", body: "https://github.com/acme/billing/pull/7" }]));
  return { log, env: { ...process.env, PATH: `${FAKE_BIN}:${process.env["PATH"] ?? ""}`, FAKE_LOG: log, FAKE_GH_ROUTES: routes, GH_TOKEN: "stub" } };
}

/** Merges the clone's HEAD into origin/main as a host would: with a merge commit, or squashed. Returns the host's clone. */
function mergeOnHost(r: { root: string; clone: string }, how: "merge" | "squash"): string {
  git(r.clone, "push", "-q", "-f", "origin", "HEAD:refs/heads/tera/policy-x");
  const host = join(r.root, "host");
  git(r.root, "clone", "-q", join(r.root, "origin.git"), host);
  git(host, "config", "user.name", "Host");
  git(host, "config", "user.email", "host@test");
  if (how === "merge") git(host, "merge", "-q", "--no-ff", "-m", "Merge pull request #7", "origin/tera/policy-x");
  else {
    git(host, "merge", "-q", "--squash", "origin/tera/policy-x");
    git(host, "commit", "-qm", "terafactory: change settings (#7)");
  }
  git(host, "push", "-q", "origin", "main");
  git(r.clone, "fetch", "-q", "origin");
  return host;
}

/** Another change reaching origin/main from the host's clone. */
function hostCommit(r: { clone: string }, host: string, file: string, text: string): void {
  writeFileSync(join(host, file), text);
  git(host, "add", file);
  git(host, "commit", "-qm", `change ${file}`);
  git(host, "push", "-q", "origin", "main");
  git(r.clone, "fetch", "-q", "origin");
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !done(); i++) await new Promise((res) => setTimeout(res, 100));
}

describe("policy changes go through a policy branch (KT-195)", () => {
  it("commits on a new policy branch, leaves the default branch alone, and opens a pull request for it", async () => {
    const r = repo();
    try {
      const main = head(r.clone, "main");
      assert.equal(save(r.clone, 5), true);
      assert.equal(head(r.clone, "main"), main, "the default branch is unchanged");
      assert.equal(branchOf(r.clone), BRANCH, "the policy branch is checked out, so the floor runs with the change");
      assert.match(git(r.clone, "log", "-1", "--format=%B").stdout, /Tera-Operator: priya\nTera-Roles: admin, engineering_lead/);
      assert.equal(policyStatus(r.clone).pending, true, "the policy branch differs from origin/main");

      const { env, log } = ghEnv(r.root);
      const p = await publishPolicy(r.clone, "change settings: max_attempts", WHO, env);
      assert.deepEqual(p, { kind: "pull_request", branch: BRANCH, number: 7, url: "https://github.com/acme/billing/pull/7" });
      assert.equal(head(r.origin, BRANCH), head(r.clone), "the branch carries the commit");
      assert.equal(head(r.origin, "main"), main, "nothing was pushed to main");
      assert.match(readFileSync(log, "utf8"), new RegExp(`pr create --base main --head ${BRANCH} --title terafactory: change settings: max_attempts --body priya changed the factory's policy on the terafactory floor`));
      assert.deepEqual(policyStatus(r.clone), { pending: true, trusted: "origin/main", changes: [{ subject: "Change factory settings: max_attempts (terafactory floor)", by: "priya" }], pull_request: { number: 7, url: "https://github.com/acme/billing/pull/7" } });
      assert.equal(publicationText(p), ` Committed on ${BRANCH}, in pull request #7: certification uses it once that is merged.`);
    } finally {
      r.cleanup();
    }
  });

  it("says when the policy pull request's CI fails a required check: it changes no project code, so the default branch fails it already (ADR-066 D8)", async () => {
    const r = repo();
    try {
      writeFileSync(join(r.clone, "agentic.config.yaml"), `${CONFIG("github")}certify:\n  required_gates: [python-checks, dashboard-checks]\n`);
      assert.equal(commitPolicy(r.clone, ["agentic.config.yaml"], "Set up terafactory (terafactory floor)", WHO, AT), true);
      const { env } = ghEnv(r.root);
      await publishPolicy(r.clone, "set up terafactory", WHO, env);
      const routes = join(r.root, "gh-routes.json");
      writeFileSync(routes, JSON.stringify([{ match: "pr checks 7", body: [{ name: "python-checks", state: "fail", link: "" }, { name: "dashboard-checks", state: "pass", link: "" }, { name: "lint-docs", state: "fail", link: "" }] }]));
      await readPolicyPrChecks(r.clone, env);
      assert.deepEqual(policyStatus(r.clone).failing_on_base, ["python-checks"], "only required checks count; one passing is not named");
      writeFileSync(routes, JSON.stringify([{ match: "pr checks 7", body: [{ name: "python-checks", state: "pass", link: "" }] }]));
      await readPolicyPrChecks(r.clone, env);
      assert.equal(policyStatus(r.clone).failing_on_base, undefined, "once it passes, nothing is said");
    } finally {
      r.cleanup();
    }
  });

  it("adds a second save to the open policy branch and its pull request", async () => {
    const r = repo();
    try {
      const { env, log } = ghEnv(r.root);
      save(r.clone, 5);
      const first = await publishPolicy(r.clone, "change settings: max_attempts", WHO, env);
      assert.equal(save(r.clone, 6, "github", () => new Date("2026-09-29T11:00:00Z")), true);
      assert.equal(branchOf(r.clone), BRANCH, "no second branch");
      assert.equal(git(r.clone, "rev-list", "--count", `main..${BRANCH}`).stdout.trim(), "2");
      assert.deepEqual(await publishPolicy(r.clone, "change settings: max_attempts", WHO, env), first);
      assert.equal(readFileSync(log, "utf8").match(/pr create/g)?.length, 1, "no second pull request");
      assert.equal(head(r.origin, BRANCH), head(r.clone), "the open pull request's branch moved on");
    } finally {
      r.cleanup();
    }
  });

  it("without a remote, reaches the default branch through a policy branch that is then deleted", () => {
    const r = repo("none");
    try {
      git(r.clone, "remote", "remove", "origin");
      const main = head(r.clone, "main");
      assert.equal(save(r.clone, 5, "none"), true);
      assert.equal(branchOf(r.clone), "main");
      assert.equal(head(r.clone, "main~1"), main, "main moved by the one commit");
      assert.match(git(r.clone, "log", "-1", "--format=%s").stdout, /^Change factory settings: max_attempts/);
      assert.equal(git(r.clone, "branch", "--list", "tera/policy-*").stdout.trim(), "", "the policy branch is gone");
      assert.deepEqual(policyStatus(r.clone), { pending: false, trusted: null });
    } finally {
      r.cleanup();
    }
  });

  it("refuses on any other branch, and makes no branch when nothing changed", () => {
    const r = repo();
    try {
      assert.equal(commitPolicy(r.clone, ["agentic.config.yaml"], "no change", WHO, AT), false);
      assert.equal(git(r.clone, "branch", "--list", "tera/policy-*").stdout.trim(), "", "no empty policy branch");
      git(r.clone, "checkout", "-q", "-b", "feature");
      assert.equal(canCommitPolicy(r.clone), false);
      assert.equal(save(r.clone, 5), false);
      assert.equal(branchOf(r.clone), "feature");
    } finally {
      r.cleanup();
    }
  });

  it("says how to publish it when no git host is connected", async () => {
    const r = repo("none");
    try {
      save(r.clone, 5, "none");
      const p = await publishPolicy(r.clone, "connect jira as the tracker", WHO);
      assert.equal(p.kind, "not_published");
      assert.match(publicationText(p), new RegExp(`Not on the remote yet, so certification still uses the old rules: push ${BRANCH} to origin and merge it into main: certification reads the policy from origin/main, and no git host is connected`));
      assert.match(policyStatus(r.clone).how ?? "", new RegExp(`push ${BRANCH} to origin`));
    } finally {
      r.cleanup();
    }
  });

  for (const how of ["merge", "squash"] as const) {
    it(`once the pull request is merged (${how}), returns the checkout to the default branch, caught up, and deletes the policy branch`, async () => {
      const r = repo();
      try {
        save(r.clone, 5);
        writeFileSync(join(r.clone, "notes.txt"), "mine\n");
        assert.deepEqual(syncBase(r.clone), { kind: "in_step" }, "still under review: it stays");
        assert.equal(branchOf(r.clone), BRANCH);
        mergeOnHost(r, how);
        const refresh = policyRefresher(r.clone, 0);
        refresh();
        await until(() => branchOf(r.clone) === "main");
        assert.equal(branchOf(r.clone), "main");
        assert.equal(head(r.clone), head(r.clone, "origin/main"), "caught up");
        assert.equal(git(r.clone, "branch", "--list", BRANCH).stdout.trim(), "", "the policy branch is deleted");
        assert.match(readFileSync(join(r.clone, "agentic.config.yaml"), "utf8"), /max_attempts: 5/, "the merged policy is what the checkout holds");
        assert.equal(readFileSync(join(r.clone, "notes.txt"), "utf8"), "mine\n", "uncommitted work is untouched");
        assert.deepEqual(policyStatus(r.clone), { pending: false, trusted: "origin/main" });
      } finally {
        r.cleanup();
      }
    });
  }
});

describe("the local default branch catches up (KT-194)", () => {
  it("fast-forwards when the remote moved on, and moves to it after a squash of a commit made on main by hand", () => {
    const ff = repo();
    try {
      byHand(ff.clone);
      const host = mergeOnHost(ff, "merge");
      hostCommit(ff, host, "README.md", "# docs\n");
      assert.deepEqual(syncBase(ff.clone), { kind: "fast_forwarded" });
      assert.equal(head(ff.clone), head(ff.clone, "origin/main"));
      assert.deepEqual(syncBase(ff.clone), { kind: "in_step" });
    } finally {
      ff.cleanup();
    }
    const squash = repo();
    try {
      byHand(squash.clone);
      mergeOnHost(squash, "squash");
      assert.deepEqual(syncBase(squash.clone), { kind: "moved_to_remote" });
      assert.equal(head(squash.clone), head(squash.clone, "origin/main"));
    } finally {
      squash.cleanup();
    }
  });

  it("leaves it for a person when main has other work, another branch is checked out, or uncommitted changes are in the way", async () => {
    const other = repo();
    try {
      byHand(other.clone);
      mergeOnHost(other, "squash");
      writeFileSync(join(other.clone, "src.ts"), "export const x = 1;\n");
      git(other.clone, "add", "src.ts");
      git(other.clone, "commit", "-qm", "local work");
      assert.match((syncBase(other.clone) as { why: string }).why, /main has 2 commit\(s\) origin\/main does not; git pull in main/);
    } finally {
      other.cleanup();
    }
    const branch = repo();
    try {
      const host = mergeOnHost(branch, "merge");
      hostCommit(branch, host, "README.md", "# docs\n");
      git(branch.clone, "checkout", "-q", "-b", "feature");
      assert.match((syncBase(branch.clone) as { why: string }).why, /main is behind origin\/main and another branch is checked out/);
    } finally {
      branch.cleanup();
    }
    const dirty = repo();
    try {
      byHand(dirty.clone);
      const host = mergeOnHost(dirty, "squash");
      // Someone else also changed a file on the remote, and the person has that file edited, uncommitted.
      hostCommit(dirty, host, "README.md", "# From the host\n");
      writeFileSync(join(dirty.clone, "README.md"), "# Mine, not committed\n");
      assert.match((syncBase(dirty.clone) as { why: string }).why, /would overwrite uncommitted changes/);
      assert.equal(readFileSync(join(dirty.clone, "README.md"), "utf8"), "# Mine, not committed\n", "the uncommitted change stays");
      // The background refresh records it for the header.
      const refresh = policyRefresher(dirty.clone, 0);
      refresh();
      await until(() => policyStatus(dirty.clone).needs_pull !== undefined);
      assert.match(policyStatus(dirty.clone).needs_pull ?? "", /would overwrite uncommitted changes/);
    } finally {
      dirty.cleanup();
    }
  });
});

describe("a policy branch is brought up to date before each publish (KT-289)", () => {
  // The testbed's PR #30: two lessons pull requests were open at once, both appending to AGENTS.memory.md; once the first
  // merged the second conflicted, got no CI and never merged, and the checkout stayed on its branch for hours.
  const lessons = (entries: readonly string[]) => `# Lessons\n\n${entries.map((e) => `### ${e}\nOutcome: PASS\n`).join("\n")}`;

  it("merges what reached the default branch meanwhile, keeping every lesson from both sides, and pushes plainly", async () => {
    const r = repo();
    try {
      writeFileSync(join(r.clone, "AGENTS.memory.md"), lessons(["one"]));
      git(r.clone, "add", "-A");
      git(r.clone, "commit", "-qm", "lessons");
      git(r.clone, "push", "-q", "origin", "main");
      writeFileSync(join(r.clone, "AGENTS.memory.md"), lessons(["one", "two (on the open branch)"]));
      assert.equal(commitPolicy(r.clone, ["AGENTS.memory.md"], "terafactory: record lessons from finished tickets", WHO, AT), true);
      const { env } = ghEnv(r.root);
      assert.equal((await publishPolicy(r.clone, "record lessons from finished tickets", WHO, env)).kind, "pull_request");
      // Another lessons pull request merges on the host, appending at the same place.
      const host = join(r.root, "host");
      git(r.root, "clone", "-q", r.origin, host);
      git(host, "config", "user.name", "Host");
      git(host, "config", "user.email", "host@test");
      hostCommit(r, host, "AGENTS.memory.md", lessons(["one", "three (merged first)"]));
      // The next lessons on the open branch.
      writeFileSync(join(r.clone, "AGENTS.memory.md"), lessons(["one", "two (on the open branch)", "four"]));
      assert.equal(commitPolicy(r.clone, ["AGENTS.memory.md"], "terafactory: record lessons from finished tickets", WHO, AT), true);
      const published = await publishPolicy(r.clone, "record lessons from finished tickets", WHO, env);
      assert.equal(published.kind, "pull_request");
      assert.equal(git(r.clone, "merge-base", "--is-ancestor", "origin/main", "HEAD").status, 0, "the branch now holds what merged meanwhile");
      const text = readFileSync(join(r.clone, "AGENTS.memory.md"), "utf8");
      for (const e of ["one", "two (on the open branch)", "three (merged first)", "four"]) assert.match(text, new RegExp(`### ${e.replace(/[()]/g, "\\$&")}`), `keeps ${e}`);
      assert.doesNotMatch(text, /^(<<<<<<<|=======|>>>>>>>)/m);
      assert.equal(head(r.clone), head(r.clone, `origin/${BRANCH}`), "pushed without force: the remote branch is the merge");
    } finally {
      r.cleanup();
    }
  });

  it("stops and names the file when the same setting changed on both sides, leaving the branch as it was", async () => {
    const r = repo();
    try {
      assert.equal(save(r.clone, 3), true);
      const { env } = ghEnv(r.root);
      assert.equal((await publishPolicy(r.clone, "change settings", WHO, env)).kind, "pull_request");
      const host = join(r.root, "host");
      git(r.root, "clone", "-q", r.origin, host);
      git(host, "config", "user.name", "Host");
      git(host, "config", "user.email", "host@test");
      hostCommit(r, host, "agentic.config.yaml", `${CONFIG("github")}factory:\n  max_attempts: 7\n`);
      assert.equal(save(r.clone, 4), true);
      const before = head(r.clone);
      const published = await publishPolicy(r.clone, "change settings", WHO, env);
      assert.equal(published.kind, "not_published");
      assert.match(published.kind === "not_published" ? published.how : "", /conflicts with main in agentic\.config\.yaml/);
      assert.equal(head(r.clone), before, "nothing merged");
      assert.equal(git(r.clone, "status", "--porcelain", "--untracked-files=no").stdout.trim(), "", "no merge left half done");
    } finally {
      r.cleanup();
    }
  });
});

describe("one rolling policy pull request, or straight to the default branch (KT-362)", () => {
  /** A save under factory.policy_changes, as the floor writes it. */
  const saveWith = (clone: string, attempts: number, mode: "pull_request" | "direct", now = AT): boolean => {
    writeFileSync(join(clone, "agentic.config.yaml"), `${CONFIG("github")}factory:\n  max_attempts: ${attempts}\n  policy_changes: ${mode}\n`);
    return commitPolicy(clone, ["agentic.config.yaml"], `Change factory settings: max_attempts (terafactory floor)`, WHO, now);
  };

  it("lists each change waiting in the open pull request, with who made it", async () => {
    const r = repo();
    try {
      const { env } = ghEnv(r.root);
      assert.equal(save(r.clone, 4), true);
      await publishPolicy(r.clone, "change settings", WHO, env);
      git(r.clone, "-c", "user.name=CI", "-c", "user.email=ci@test", "commit", "-q", "--allow-empty", "-m", "Connect jira as the tracker (terafactory floor)", "-m", "Tera-Operator: ana\nTera-Roles: admin");
      const status = policyStatus(r.clone);
      assert.equal(status.pull_request?.number, 7);
      assert.deepEqual(status.changes, [{ subject: "Change factory settings: max_attempts (terafactory floor)", by: "priya" }, { subject: "Connect jira as the tracker (terafactory floor)", by: "ana" }]);
    } finally {
      r.cleanup();
    }
  });

  it("commits a project's policy change straight to its default branch and pushes it, when it chose to", async () => {
    const r = repo();
    try {
      // The choice is itself a policy change: here it is already on the default branch.
      writeFileSync(join(r.clone, "agentic.config.yaml"), `${CONFIG("github")}factory:\n  policy_changes: direct\n`);
      git(r.clone, "commit", "-qam", "direct");
      git(r.clone, "push", "-q", "origin", "main");
      assert.equal(saveWith(r.clone, 6, "direct"), true);
      assert.equal(branchOf(r.clone), "main", "no policy branch");
      const pub = await publishPolicy(r.clone, "change settings", WHO, ghEnv(r.root).env);
      assert.deepEqual(pub, { kind: "pushed", branch: "main" });
      assert.equal(head(r.origin, "main"), head(r.clone), "the default branch has it");
      assert.equal(policyStatus(r.clone).pending, false);
    } finally {
      r.cleanup();
    }
  });

  it("opens the pull request instead when the default branch refuses the push, saying why", async () => {
    const r = repo();
    try {
      writeFileSync(join(r.clone, "agentic.config.yaml"), `${CONFIG("github")}factory:\n  policy_changes: direct\n`);
      git(r.clone, "commit", "-qam", "direct");
      git(r.clone, "push", "-q", "origin", "main");
      const hook = join(r.origin, "hooks", "pre-receive");
      writeFileSync(hook, "#!/bin/sh\nwhile read o n ref; do [ \"$ref\" = refs/heads/main ] && { echo 'protected branch hook declined' >&2; exit 1; }; done; exit 0\n");
      spawnSync("chmod", ["+x", hook]);
      const before = head(r.origin, "main");
      assert.equal(saveWith(r.clone, 7, "direct"), true);
      const pub = await publishPolicy(r.clone, "change settings", WHO, ghEnv(r.root).env);
      assert.equal(pub.kind, "pull_request");
      assert.match(pub.kind === "pull_request" ? pub.direct_refused ?? "" : "", /protected branch hook declined/);
      assert.match(branchOf(r.clone), /^tera\/policy-/);
      assert.equal(head(r.origin, "main"), before, "the default branch is unchanged");
    } finally {
      r.cleanup();
    }
  });
});
