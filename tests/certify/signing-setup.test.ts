// FR-CERT-05, design.md §9.7: `terafactory signing init` turns
// signing on in one step, never puts the private key in the repository, is
// idempotent, and a loop run afterwards produces a signed certificate that
// the floor labels Signed (an unsigned one is labelled Unsigned).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";

import { initSigning, signingStatus, SigningSetupError } from "../../cli/src/certify/signing-setup.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const KEYRING = ".terafactory-keyring.json";
const CONFIG = "# the project's own comment survives\nproject:\n  name: demo\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n";
const NOW = () => new Date("2026-09-26T12:00:00Z");

function repo(config = CONFIG) {
  const root = mkdtempSync(join(tmpdir(), "tera-signing-init-"));
  const keys = mkdtempSync(join(tmpdir(), "tera-signing-keys-"));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "ci@test");
  git("config", "user.name", "CI");
  writeFileSync(join(root, "agentic.config.yaml"), config);
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return { root, keyPath: join(keys, "demo-ed25519"), git, cleanup: () => { rmSync(root, { recursive: true, force: true }); rmSync(keys, { recursive: true, force: true }); } };
}

describe("terafactory signing init", () => {
  it("creates the key outside the repo, records its public half, turns ssh signing on and points .env at the key", () => {
    const r = repo();
    try {
      const out = initSigning({ repoRoot: r.root, projectName: "demo", keyringPath: KEYRING, keyPath: r.keyPath, now: NOW });
      assert.deepEqual({ created: out.createdKey, added: out.addedToKeyring, id: out.keyId }, { created: true, added: true, id: "demo-20260926" });
      assert.ok(existsSync(r.keyPath) && existsSync(`${r.keyPath}.pub`));
      const keyring = JSON.parse(readFileSync(join(r.root, KEYRING), "utf8"));
      assert.equal(keyring.current, "demo-20260926");
      assert.equal(keyring.keys[0].public_key, readFileSync(`${r.keyPath}.pub`, "utf8").trim());
      const configText = readFileSync(join(r.root, "agentic.config.yaml"), "utf8");
      assert.equal((parseYaml(configText) as { signing: { provider: string } }).signing.provider, "ssh");
      assert.match(configText, /# the project's own comment survives/);
      assert.match(readFileSync(join(r.root, ".env"), "utf8"), new RegExp(`^TERA_SIGNING_SSH_KEY=${r.keyPath}$`, "m"));
      assert.match(readFileSync(join(r.root, ".gitignore"), "utf8"), /^\.env$/m);
      assert.equal(signingStatus(r.root, "ssh", KEYRING, {}).ready, true);
      const again = initSigning({ repoRoot: r.root, projectName: "demo", keyringPath: KEYRING, keyPath: r.keyPath, now: NOW });
      assert.deepEqual({ created: again.createdKey, added: again.addedToKeyring }, { created: false, added: false }, "a second run changes nothing");
      assert.equal(JSON.parse(readFileSync(join(r.root, KEYRING), "utf8")).keys.length, 1);
    } finally {
      r.cleanup();
    }
  });

  it("refuses a private key inside the repository", () => {
    const r = repo();
    try {
      assert.throws(() => initSigning({ repoRoot: r.root, projectName: "demo", keyringPath: KEYRING, keyPath: join(r.root, "keys", "k") }),
        (e: unknown) => e instanceof SigningSetupError && e.failure_mode === "signing.key_in_repository");
      assert.equal(existsSync(join(r.root, "keys")), false);
    } finally {
      r.cleanup();
    }
  });

  it("with --commit commits the policy and keyring, never .env", () => {
    const r = repo();
    try {
      const out = initSigning({ repoRoot: r.root, projectName: "demo", keyringPath: KEYRING, keyPath: r.keyPath, commit: true, now: NOW });
      assert.equal(out.committed, true);
      const files = r.git("show", "--name-only", "--format=", "HEAD").stdout.trim().split("\n").sort();
      assert.deepEqual(files, [".gitignore", KEYRING, "agentic.config.yaml"]);
      assert.equal(r.git("status", "--porcelain").stdout.trim(), "", ".env is ignored, so nothing is left over");
    } finally {
      r.cleanup();
    }
  });

  it("reports not ready before init and names a keyring that fails its contract", () => {
    const r = repo();
    try {
      assert.equal(signingStatus(r.root, "none", KEYRING, {}).ready, false);
      writeFileSync(join(r.root, KEYRING), JSON.stringify({ schema_version: 1, current: "x", keys: [] }));
      const s = signingStatus(r.root, "ssh", KEYRING, {});
      assert.deepEqual({ present: s.keyring.present, valid: s.keyring.valid, ready: s.ready }, { present: true, valid: false, ready: false });
    } finally {
      r.cleanup();
    }
  });
});

describe("the loop signs once signing init is committed, and the floor says so", () => {
  const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
  const agent = (): HarnessClient => {
    const none = new NoneHarnessClient();
    return {
      run: async (u, w, p, d) => {
        writeFileSync(join(w, "built.txt"), "ok\n");
        return none.run(u, w, p, d);
      },
      resume: (i, p) => none.resume(i, p),
      stop: (i) => none.stop(i),
      events: (i) => none.events(i),
    };
  };
  const decided = (root: string) => {
    const runs = join(runtimeDir(root), "runs");
    return readdirSync(runs).flatMap((run) => readEventLog(join(runs, run, "events.jsonl")).filter((e) => e.type === "certify.decided").map((e) => e.payload as { verdict: string; signed?: boolean }));
  };

  it("records signed: true and the unit summary carries it", async () => {
    const f = fixtureRepo(PROJECT);
    const keys = mkdtempSync(join(tmpdir(), "tera-signing-keys-"));
    try {
      initSigning({ repoRoot: f.root, projectName: "certifiable", keyringPath: KEYRING, keyPath: join(keys, "k"), commit: true, now: NOW });
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent() });
      assert.deepEqual(decided(f.root).map((p) => [p.verdict, p.signed]), [["CERTIFIED", true]]);
      assert.equal(projectFactoryState(loadFactoryEvents(f.root), { now: NOW() }).units["CERT-1"]?.signed, true);
    } finally {
      f.cleanup();
      rmSync(keys, { recursive: true, force: true });
    }
  });

  it("records signed: false for an unsigned certificate, so the floor never calls it Signed", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent() });
      assert.deepEqual(decided(f.root).map((p) => [p.verdict, p.signed]), [["CERTIFIED", false]]);
      assert.equal(projectFactoryState(loadFactoryEvents(f.root), { now: NOW() }).units["CERT-1"]?.signed, false);
    } finally {
      f.cleanup();
    }
  });
});
