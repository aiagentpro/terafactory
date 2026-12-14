// each company keeps its own certificates and provenance in its
// repository. A real loop run commits the certificate, its statement, its
// evidence and the unit's provenance to a records branch of their own,
// sharing no history with the change; a fresh clone verifies from that
// branch with no server, and an edited record does not verify; publishers
// that race keep each other's records.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { initSigning } from "../../cli/src/certify/signing-setup.ts";
import { commitRecords } from "../../cli/src/certify/records.ts";
import { runCertifyCommand } from "../../cli/src/cli/certify.ts";
import { keepRepositorySettings } from "../../cli/src/services/settings-history.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const BRANCH = "terafactory/records";

const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });
const tree = (cwd: string, ref: string) => git(cwd, "ls-tree", "-r", "--name-only", ref).stdout.trim().split("\n");

async function verify(cwd: string, args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => { out += String(chunk); return true; }) as typeof process.stdout.write;
  try {
    return { code: await runCertifyCommand(["verify", ...args, "--policy-ref", "main"], cwd), out };
  } finally {
    process.stdout.write = write;
  }
}

describe("certificates and provenance kept in the customer's repository (KT-338)", () => {
  it("commits each certificate with its evidence and provenance to the records branch, and a fresh clone verifies from it", async () => {
    const f = fixtureRepo(PROJECT);
    const keys = mkdtempSync(join(tmpdir(), "tera-records-keys-"));
    const fresh = mkdtempSync(join(tmpdir(), "tera-records-clone-"));
    try {
      initSigning({ repoRoot: f.root, projectName: "certifiable", keyringPath: ".terafactory-keyring.json", keyPath: join(keys, "k"), commit: true });
      const none = new NoneHarnessClient();
      const agent: HarnessClient = {
        run: async (u, w, p, d) => { writeFileSync(join(w, "built.txt"), "ok\n"); return none.run(u, w, p, d); },
        resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
      };
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });

      const files = tree(f.root, BRANCH);
      const certPath = files.find((p) => /^\.terafactory\/certificates\/[0-9a-f]{40}\/[^/]+\.json$/.test(p) && !p.endsWith(".intoto.json"))!;
      assert.ok(certPath, files.join("\n"));
      assert.ok(files.includes(certPath.replace(/\.json$/, ".intoto.json")), "its in-toto statement");
      assert.ok(files.some((p) => p.startsWith(".terafactory/evidence/") && p.endsWith(".yaml")), "the evidence it names");
      assert.ok(files.some((p) => /^\.terafactory\/provenance\/units\/[^/]+\/builder-provenance-attempt-1\.json$/.test(p)), "the unit's provenance");
      assert.equal(git(f.root, "merge-base", "main", BRANCH).status, 1, "a branch of its own, sharing no history with the change");
      assert.ok(!tree(f.root, "main").some((p) => p.startsWith(".terafactory/certificates/")), "never mixed into the change");
      assert.equal(readFileSync(join(f.root, certPath), "utf8"), git(f.root, "show", `${BRANCH}:${certPath}`).stdout, "the signed bytes, as written");

      assert.equal(git(tmpdir(), "clone", "-q", f.root, fresh).status, 0);
      const ok = await verify(fresh, [certPath, "--records", `origin/${BRANCH}`]);
      assert.equal(ok.code, 0, ok.out);
      assert.match(ok.out, /VERIFIED .* signed by certifiable-/);
      assert.match(ok.out, /evidence: 2 record\(s\) re-checked, intact/);

      const evidencePath = tree(fresh, `origin/${BRANCH}`).find((p) => p.startsWith(".terafactory/evidence/") && p.includes("command.test_unit"))!;
      const edited = join(fresh, "edited.yaml");
      writeFileSync(edited, git(fresh, "show", `origin/${BRANCH}:${evidencePath}`).stdout.replace(/PASS/g, "FAIL"));
      git(fresh, "branch", BRANCH, `origin/${BRANCH}`);
      assert.ok(commitRecords(fresh, BRANCH, [{ from: edited, path: evidencePath }], "edit"));
      const bad = await verify(fresh, [certPath, "--records", BRANCH]);
      assert.equal(bad.code, 1, bad.out);
      assert.match(bad.out, /NOT VERIFIED — evidence/);
    } finally {
      f.cleanup();
      rmSync(keys, { recursive: true, force: true });
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  it("a hosted project signs with the keyring the platform keeps, and its records carry it so a clone verifies with no server (KT-434, ADR-090)", async () => {
    const f = fixtureRepo(PROJECT);
    const data = mkdtempSync(join(tmpdir(), "tera-records-platform-"));
    const keys = mkdtempSync(join(tmpdir(), "tera-records-keys-"));
    const fresh = mkdtempSync(join(tmpdir(), "tera-records-clone-"));
    const saved = process.env["TERA_PLATFORM_DATA"];
    try {
      mkdirSync(join(data, "orgs", "o1", "repos"), { recursive: true });
      // A platform checkout is a clone: its origin's HEAD names the branch certification trusts.
      const origin = join(data, "origin.git");
      git(data, "init", "-q", "--bare", origin);
      if (git(f.root, "remote").stdout.trim() === "") git(f.root, "remote", "add", "origin", origin);
      else git(f.root, "remote", "set-url", "origin", origin);
      git(f.root, "push", "-q", "origin", "main");
      git(f.root, "remote", "set-head", "origin", "main");
      const checkout = join(data, "orgs", "o1", "repos", "certifiable");
      symlinkSync(f.root, checkout);
      process.env["TERA_PLATFORM_DATA"] = data;
      keepRepositorySettings(checkout);
      initSigning({ repoRoot: checkout, projectName: "certifiable", keyringPath: ".terafactory-keyring.json", keyPath: join(keys, "k"), commit: true });
      assert.ok(!existsSync(join(f.root, ".terafactory-keyring.json")), "no keyring in the repository");
      assert.equal(git(f.root, "status", "--porcelain").stdout, "", "nothing to commit or merge");
      const kept = join(data, "orgs", "o1", "settings", "certifiable", "keyring.json");
      assert.ok(existsSync(kept));
      const none = new NoneHarnessClient();
      const agent: HarnessClient = {
        run: async (u, w, p, d) => { writeFileSync(join(w, "built.txt"), "ok\n"); return none.run(u, w, p, d); },
        resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
      };
      await runOnce({ repoRoot: checkout, terafactoryRoot: REPO_ROOT, harness: agent });
      const files = tree(f.root, BRANCH);
      const certPath = files.find((p) => /^\.terafactory\/certificates\/[0-9a-f]{40}\/[^/]+\.json$/.test(p) && !p.endsWith(".intoto.json"))!;
      assert.ok(certPath, files.join("\n"));
      const cert = JSON.parse(readFileSync(join(f.root, certPath), "utf8")) as { policy: { ref: string }; signature?: unknown };
      assert.match(cert.policy.ref, /^terafactory:settings@v\d+$/);
      assert.ok(cert.signature, "signed with no keyring merged anywhere");
      assert.equal(git(f.root, "show", `${BRANCH}:.terafactory/trust/keyring.json`).stdout, readFileSync(kept, "utf8"), "the records carry the platform's keyring");

      delete process.env["TERA_PLATFORM_DATA"];
      assert.equal(git(tmpdir(), "clone", "-q", f.root, fresh).status, 0);
      const ok = await verify(fresh, [certPath, "--records", `origin/${BRANCH}`]);
      assert.equal(ok.code, 0, ok.out);
      assert.match(ok.out, /VERIFIED .* signed by certifiable-/);

      // A keyring swapped on the records branch for one with another key fails closed.
      const other = mkdtempSync(join(tmpdir(), "tera-records-other-"));
      try {
        spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(other, "k")]);
        const swapped = JSON.parse(readFileSync(kept, "utf8")) as { keys: { public_key: string }[] };
        swapped.keys[0]!.public_key = readFileSync(join(other, "k.pub"), "utf8").trim();
        writeFileSync(join(other, "keyring.json"), JSON.stringify(swapped));
        git(fresh, "branch", BRANCH, `origin/${BRANCH}`);
        assert.ok(commitRecords(fresh, BRANCH, [{ from: join(other, "keyring.json"), path: ".terafactory/trust/keyring.json" }], "swap"));
        const bad = await verify(fresh, [certPath, "--records", BRANCH]);
        assert.equal(bad.code, 1, bad.out);
        assert.match(bad.out, /NOT VERIFIED/);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    } finally {
      if (saved === undefined) delete process.env["TERA_PLATFORM_DATA"];
      else process.env["TERA_PLATFORM_DATA"] = saved;
      f.cleanup();
      for (const d of [data, keys, fresh]) rmSync(d, { recursive: true, force: true });
    }
  });

  it("keeps every publisher's records when they race, and commits nothing when nothing is new", () => {
    const work = mkdtempSync(join(tmpdir(), "tera-records-race-"));
    try {
      const origin = join(work, "origin.git");
      git(work, "init", "-q", "--bare", origin);
      const a = join(work, "a");
      const b = join(work, "b");
      for (const c of [a, b]) git(work, "clone", "-q", origin, c);
      const file = (name: string) => {
        const p = join(work, name);
        writeFileSync(p, `${name}\n`);
        return p;
      };
      assert.ok(commitRecords(a, BRANCH, [{ from: file("one"), path: ".terafactory/certificates/c1/one.json" }], "one"));
      assert.equal(git(a, "push", "-q", "origin", BRANCH).status, 0);
      assert.ok(commitRecords(b, BRANCH, [{ from: file("two"), path: ".terafactory/certificates/c2/two.json" }], "two"), "b's push of this one fails: it does not know a's");
      git(b, "fetch", "-q", "origin", `+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}`);
      assert.ok(commitRecords(b, BRANCH, [{ from: file("three"), path: ".terafactory/certificates/c3/three.json" }], "three"));
      assert.deepEqual(tree(b, BRANCH), [".terafactory/certificates/c1/one.json", ".terafactory/certificates/c2/two.json", ".terafactory/certificates/c3/three.json"]);
      assert.equal(git(b, "merge-base", "--is-ancestor", `origin/${BRANCH}`, BRANCH).status, 0, "a fast-forward of the host's copy");
      assert.equal(git(b, "push", "-q", "origin", BRANCH).status, 0);
      assert.equal(commitRecords(b, BRANCH, [{ from: file("three"), path: ".terafactory/certificates/c3/three.json" }], "again"), null);
      assert.equal(git(b, "status", "--porcelain").stdout, "", "no checkout or index touched");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
