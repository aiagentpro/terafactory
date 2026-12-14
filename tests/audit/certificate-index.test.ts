// one index of certificates and audit chains across repositories.
// Three real loop runs, each in its own repository with real ssh signing,
// are indexed (AC1); a tampered certificate is refused while the others
// verify (AC2); the export verifies offline once the repositories are gone,
// and an edited export does not (AC3).

import { after, before, describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { initSigning } from "../../cli/src/certify/signing-setup.ts";
import { readCertificates } from "../../cli/src/floor/records.ts";
import { buildIndexExport, listCertificates, loadRepositories, repositoriesAt, verifyIndexExport, IndexError } from "../../cli/src/audit/certificate-index.ts";
import { runIndexCommand } from "../../cli/src/cli/repo-index.ts";
import { canonicalDigest } from "../../cli/src/runtime/canonical-json.ts";
import type { AgentId } from "../../cli/src/types/generated/vocabulary.ts";
import type { CertificateIndex } from "../../cli/src/types/generated/certificate-index.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const NOW = new Date("2026-10-01T12:00:00Z");

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

/** A repository whose one ticket the loop certified, signed, with the agent recorded in its provenance. */
async function certifiedRepo(ticket: string, agent: AgentId, keys: string): Promise<{ root: string; cleanup: () => void }> {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), `# Backlog\n\n## Ready\n- [${ticket}] Write built.txt\n\n## Done\n`);
  git(f.root, "commit", "-q", "-am", "ticket");
  initSigning({ repoRoot: f.root, projectName: basename(f.root), keyringPath: ".terafactory-keyring.json", keyPath: join(keys, ticket), commit: true });
  const none = new NoneHarnessClient();
  const client: HarnessClient = {
    run: async (u, w, p, d) => { writeFileSync(join(w, "built.txt"), "ok\n"); return { ...(await none.run(u, w, p, d)), agent }; },
    resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
  await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: client });
  return f;
}

/** An edited export with its content hash recomputed, as a forger would. */
function reseal(doc: CertificateIndex): CertificateIndex {
  const body: Partial<CertificateIndex> = { ...doc };
  delete body.content_hash;
  return { ...doc, content_hash: canonicalDigest(body) };
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string }> {
  let out = "";
  const write = process.stdout.write.bind(process.stdout);
  // The test runner reports to its parent over stdout as bytes; only the command's text is captured.
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: never[]) => (typeof chunk === "string" ? ((out += chunk), true) : write(chunk, ...rest))) as typeof process.stdout.write;
  try {
    return { code: await fn(), out };
  } finally {
    process.stdout.write = write;
  }
}

describe("terafactory index across repositories (KT-253)", () => {
  const TICKETS = [["IDX-1", "codex"], ["IDX-2", "claude-code"], ["IDX-3", "opencode"]] as const;
  let repos: { root: string; cleanup: () => void }[] = [];
  let keys = "";

  before(async () => {
    keys = mkdtempSync(join(tmpdir(), "tera-index-keys-"));
    repos = [];
    for (const [ticket, agent] of TICKETS) repos.push(await certifiedRepo(ticket, agent, keys));
  });
  after(() => {
    for (const r of repos) r.cleanup();
    rmSync(keys, { recursive: true, force: true });
  });

  it("AC1: lists every certificate of three repositories with its ticket, commit, agent and verdict", async () => {
    const indexed = repositoriesAt(repos.map((r) => r.root)).flatMap((r) => listCertificates(r));
    assert.equal(indexed.length, 3);
    for (const [i, [ticket, agent]] of TICKETS.entries()) {
      const [own] = readCertificates(repos[i]!.root).valid;
      const e = indexed.find((x) => x.ticket === ticket)!;
      assert.deepEqual({ repository: e.repository, ticket: e.ticket, commit: e.commit, agent: e.agent, verdict: e.verdict, certificate_id: e.certificate_id },
        { repository: basename(repos[i]!.root), ticket, commit: own!.certificate.subject.commit, agent, verdict: "CERTIFIED", certificate_id: own!.certificate.certificate_id });
    }
    const listed = await capture(() => runIndexCommand([...repos.flatMap((r) => ["--repo", r.root]), "--agent", "claude-code"]));
    assert.equal(listed.code, 0, listed.out);
    assert.match(listed.out, /IDX-2 {2}[0-9a-f]{12} {2}claude-code {2}CERTIFIED/);
    assert.doesNotMatch(listed.out, /IDX-1|IDX-3/);
    const byCommit = repositoriesAt([repos[0]!.root]).flatMap((r) => listCertificates(r, { commit: indexed[0]!.commit!.slice(0, 8) }));
    assert.equal(byCommit.length, 1);
    assert.equal(repositoriesAt(repos.map((r) => r.root)).flatMap((r) => listCertificates(r, { verdict: "NOT_CERTIFIED" })).length, 0);
  });

  it("AC1: reads the repositories from a declared file, and refuses one that violates its schema", () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-index-decl-"));
    try {
      const file = join(dir, "repos.yaml");
      writeFileSync(file, `schema_version: 1\nrepositories:\n${repos.map((r, i) => `  - path: ${r.root}\n    name: team-${i}\n`).join("")}`);
      assert.deepEqual(loadRepositories(file).map((r) => r.name), ["team-0", "team-1", "team-2"]);
      writeFileSync(file, "schema_version: 1\nrepositories: []\n");
      assert.throws(() => loadRepositories(file), (e: unknown) => e instanceof IndexError && e.failure_mode === "index.invalid_repositories");
      assert.throws(() => repositoriesAt([repos[0]!.root, repos[0]!.root]), /two repositories are named/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("AC2: refuses a tampered certificate in one repository while the others verify", async () => {
    const [stored] = readCertificates(repos[1]!.root).valid;
    const path = join(repos[1]!.root, stored!.path);
    const original = readFileSync(path, "utf8");
    try {
      writeFileSync(path, original.replace(/"verdict":"CERTIFIED"/, '"verdict":"NOT_CERTIFIED"'));
      const r = await capture(() => runIndexCommand([...repos.flatMap((x) => ["--repo", x.root]), "--verify"]));
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /IDX-1 .* VERIFIED — signed by /);
      assert.match(r.out, /IDX-3 .* VERIFIED — signed by /);
      assert.match(r.out, /IDX-2 .*NOT_CERTIFIED .* REFUSED — certificate: signature_invalid/);
      assert.match(r.out, /3 certificate\(s\) in 3 repositories; 1 refused, 0 chain\(s\) broken/);
    } finally {
      writeFileSync(path, original);
    }
    const clean = await capture(() => runIndexCommand([...repos.flatMap((x) => ["--repo", x.root]), "--verify"]));
    assert.equal(clean.code, 0, clean.out);
  });

  it("AC2: refuses a file that is no longer a certificate, and reports a broken chain", async () => {
    const [stored] = readCertificates(repos[2]!.root).valid;
    const path = join(repos[2]!.root, stored!.path);
    const original = readFileSync(path, "utf8");
    const runs = join(repos[0]!.root, ".terafactory", "runtime", "runs");
    const events = join(runs, readdirSync(runs)[0]!, "events.jsonl");
    const log = readFileSync(events, "utf8");
    try {
      writeFileSync(path, "{ not json");
      writeFileSync(events, log.replace(/"unit_id":"IDX-1"/, '"unit_id":"IDX-9"'));
      const r = await capture(() => runIndexCommand([...repos.flatMap((x) => ["--repo", x.root]), "--verify"]));
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /unreadable .* REFUSED — not a certificate \(unparseable\)/);
      assert.match(r.out, /run \S+ {2}BROKEN — mutation/);
    } finally {
      writeFileSync(path, original);
      writeFileSync(events, log);
    }
  });

  it("AC3: the export verifies offline after the repositories are gone; an edited export does not", async () => {
    const out = join(mkdtempSync(join(tmpdir(), "tera-index-out-")), "index.json");
    const exported = await capture(() => runIndexCommand([...repos.flatMap((x) => ["--repo", x.root]), "--export", out]));
    assert.equal(exported.code, 0, exported.out);
    // Offline: the repositories are moved away, so only the file is at hand.
    const moved = repos.map((r) => { const away = `${r.root}-away`; renameSync(r.root, away); return { r, away }; });
    try {
      const verified = await capture(() => runIndexCommand(["verify", out]));
      assert.equal(verified.code, 0, verified.out);
      assert.match(verified.out, /terafactory index verify: VERIFIED/);
      assert.equal((verified.out.match(/^ok {3}certificate /gm) ?? []).length, 3);
      assert.match(verified.out, /ok {3}chain \S+ run \S+: \d+ events intact/);

      const doc = JSON.parse(readFileSync(out, "utf8")) as CertificateIndex;
      // Editing a row's claim without its certificate, even with the hash resealed, is caught.
      const relabelled = structuredClone(doc);
      relabelled.certificates[0]!.agent = "dsh";
      assert.ok((await verifyIndexExport(relabelled)).some((f) => !f.ok && f.check === "content_hash"));
      assert.match((await verifyIndexExport(reseal(relabelled))).find((f) => !f.ok)!.detail, /ticket or agent is not what its provenance record says/);
      // A certificate edited inside the export fails its signature.
      const forged = structuredClone(doc);
      forged.certificates[0]!.certificate!.verdict = "NOT_CERTIFIED";
      forged.certificates[0]!.verdict = "NOT_CERTIFIED";
      const forgedFindings = await verifyIndexExport(reseal(forged));
      assert.match(forgedFindings.find((f) => !f.ok)!.detail, /certificate: signature_invalid/);
      // A chain edited inside the export breaks.
      const chained = structuredClone(doc);
      const run = chained.repositories[0]!.runs[0]!;
      run.events_jsonl = run.events_jsonl.split("\n").filter((_, i) => i !== 1).join("\n");
      assert.ok((await verifyIndexExport(reseal(chained))).some((f) => !f.ok && f.check.startsWith("chain ")));
      const notAnIndex = await verifyIndexExport({ schema_version: 1 });
      assert.equal(notAnIndex[0]!.check, "shape");
    } finally {
      for (const m of moved) renameSync(m.away, m.r.root);
      rmSync(resolve(out, ".."), { recursive: true, force: true });
    }
  });

  it("AC3: an export records a refusal, and that export does not verify", async () => {
    const [stored] = readCertificates(repos[0]!.root).valid;
    const path = join(repos[0]!.root, stored!.path);
    const original = readFileSync(path, "utf8");
    try {
      writeFileSync(path, original.replace(/"verdict":"CERTIFIED"/, '"verdict":"FAILED"'));
      const doc = await buildIndexExport(repositoriesAt(repos.map((r) => r.root)), {}, { indexId: "index-test", now: NOW });
      assert.deepEqual(doc.certificates.map((e) => e.verified).sort(), [false, true, true]);
      const refused = (await verifyIndexExport(doc)).filter((f) => !f.ok);
      assert.equal(refused.length, 1);
      assert.match(refused[0]!.detail, /refused when indexed: certificate: signature_invalid/);
    } finally {
      writeFileSync(path, original);
    }
  });

  it("prints usage for a missing repository list and rejects a bad filter", async () => {
    let err = "";
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      assert.equal(await runIndexCommand([]), 64);
      assert.equal(await runIndexCommand(["--repo", repos[0]!.root, "--verdict", "PASSED"]), 64);
      assert.match(err, /--verdict takes CERTIFIED, NOT_CERTIFIED, FAILED/);
    } finally {
      process.stderr.write = write;
    }
  });
});
