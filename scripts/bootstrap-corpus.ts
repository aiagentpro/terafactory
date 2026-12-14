#!/usr/bin/env node
// Runs the bootstrap over the pinned public repositories of
// tests/integration/bootstrap-corpus.json and reports, per language, how many
// are proven unattended (BOOT.5). Each repository is fetched at its pinned
// commit and run in the container sandbox: it is other people's code, and it
// never runs on this machine unless --host is given.
//
//   node --import tsx scripts/bootstrap-corpus.ts [--only id,id] [--work DIR] [--out DIR] [--host] [--keep] [--keep-cache] [--min-free-gb N] [--egress host,host]

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { bootstrapProject } from "../cli/src/bootstrap/run.ts";
import { renderMarkdown, summarize, type CorpusEntry, type CorpusResult } from "../cli/src/bootstrap/corpus.ts";
import { loadConfigFromText } from "../cli/src/config/config-loader.ts";
import { PROXY_IMAGE, pinImage } from "../cli/src/runtime/runner/docker.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FETCH_TIMEOUT_MS = 10 * 60_000;
const flag = (n: string): string | undefined => { const i = process.argv.indexOf(n); return i === -1 ? undefined : process.argv[i + 1]; };
const has = (n: string): boolean => process.argv.includes(n);

const corpus = JSON.parse(readFileSync(flag("--corpus") ?? join(ROOT, "tests/integration/bootstrap-corpus.json"), "utf8")) as { entries: CorpusEntry[] };
const only = flag("--only")?.split(",");
const entries = corpus.entries.filter((e) => !only || only.includes(e.id));
const work = flag("--work") ?? mkdtempSync(join(tmpdir(), "tera-corpus-"));
const host = has("--host");

function fetchAt(e: CorpusEntry, dir: string): string | null {
  if (existsSync(join(dir, ".git"))) return null;
  mkdirSync(dir, { recursive: true });
  const git = (args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: FETCH_TIMEOUT_MS });
  git(["init", "-q", "-b", "main"]);
  git(["remote", "add", "origin", e.repo]);
  const f = git(["fetch", "-q", "--depth", "1", "origin", e.sha]);
  if (f.status !== 0) return (f.stderr || "fetch failed").trim().split("\n").at(-1) ?? "fetch failed";
  const c = git(["checkout", "-q", "FETCH_HEAD"]);
  if (c.status !== 0) return (c.stderr || "checkout failed").trim().split("\n").at(-1) ?? "checkout failed";
  git(["checkout", "-q", "-B", "main"]);
  return null;
}

async function configFor(dir: string) {
  const base = "project:\n  name: corpus\n  languages: [other]\n  default_base: main\n  tracker: none\n  git_host: none\n";
  if (host) return loadConfigFromText(base, ROOT, dir);
  const proxy = pinImage(PROXY_IMAGE);
  if (!proxy) throw new Error(`could not pull and pin ${PROXY_IMAGE}: is Docker running?`);
  // --egress h1,h2 is what applying an egress_blocked finding does to the policy.
  const egress = (flag("--egress") ?? "").split(",").filter(Boolean);
  const text = `${base}runner:\n  checks_container:\n    image: node:22-bookworm\n    proxy_image: ${proxy}\n    cache: true\n${egress.length > 0 ? `    egress: [${egress.join(", ")}]\n` : ""}`;
  return loadConfigFromText(text, ROOT, dir);
}

// A full Docker disk fails every repository the same way ("no space left on device") and says nothing of the product.
if (!host) {
  const proxy = pinImage(PROXY_IMAGE);
  const df = proxy ? spawnSync("docker", ["run", "--rm", "--entrypoint", "df", proxy, "-Pk", "/"], { encoding: "utf8", timeout: 60_000 }) : null;
  const free = df && df.status === 0 ? Number((df.stdout.trim().split("\n").at(-1) ?? "").trim().split(/\s+/)[3]) : NaN;
  // A first run pulls a toolchain image per language; a rerun reuses them and needs far less.
  const MIN_FREE_KB = Number(flag("--min-free-gb") ?? "8") * 1024 * 1024;
  if (!proxy) throw new Error(`could not pull ${PROXY_IMAGE}: is Docker running?`);
  if (Number.isFinite(free) && free < MIN_FREE_KB) throw new Error(`Docker's disk has ${Math.round(free / 1024 / 1024 * 10) / 10} GB free; the corpus needs at least ${MIN_FREE_KB / 1024 / 1024} GB. Free space (docker image prune, docker builder prune), lower --min-free-gb, or run with --host.`);
}

const results: CorpusResult[] = [];
for (const e of entries) {
  const dir = join(work, e.id);
  const started = Date.now();
  process.stderr.write(`\n== ${e.id} (${e.language}) ${e.repo}@${e.sha.slice(0, 10)}\n`);
  const gone = fetchAt(e, dir);
  if (gone) {
    results.push({ id: e.id, language: e.language, kind: e.kind, status: "corpus_stale", iterations: 0, duration_ms: Date.now() - started, workspaces: 0, steps: [], reasons: [], signatures: [], findings: [], tests_ran: null, detail: gone });
    continue;
  }
  try {
    const out = await bootstrapProject({
      root: dir, terafactoryRoot: ROOT, config: await configFor(dir), repair: false, deriveHoldouts: false, fromConfig: false, write: false, requireSandbox: !host,
      who: { id: "corpus", roles: ["engineering_lead"] }, trace: `corpus-${e.id}`,
    });
    const r = out.result;
    results.push({
      id: e.id, language: e.language, kind: e.kind, status: r.outcome, execution: out.execution, iterations: r.iterations, duration_ms: Date.now() - started,
      workspaces: r.probe.workspaces.length,
      steps: r.probe.workspaces.map((w) => `${w.dir}: ${w.steps.map((s) => `${s.step} ${s.class}`).join(", ")}`),
      reasons: r.verdict.reasons.slice(0, 3),
      signatures: r.probe.workspaces.flatMap((w) => w.steps.filter((s) => s.class === "environment" || s.class === "timeout").map((s) => s.signature ?? `${s.step} ${s.class}`)),
      findings: out.findings.filter((f) => f.status === "open").map((f) => f.kind),
      tests_ran: r.baseline ? r.baseline.tests_ran : null,
      broken: r.verdict.broken.slice(0, 12).map((b) => ({ workspace: b.workspace, step: b.step, tail: b.output_tail.slice(-700) })),
    });
  } catch (err) {
    results.push({ id: e.id, language: e.language, kind: e.kind, status: "error", iterations: 0, duration_ms: Date.now() - started, workspaces: 0, steps: [], reasons: [], signatures: [], findings: [], tests_ran: null, detail: err instanceof Error ? err.message.slice(0, 200) : String(err) });
  }
  // The package cache this repository's run created (labelled with its checkout) goes with it: a corpus must not fill the disk it runs on.
  if (!host && !has("--keep-cache")) {
    const vols = spawnSync("docker", ["volume", "ls", "-q", "--filter", `label=tera.root=${dir}`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
    if (vols.length > 0) spawnSync("docker", ["volume", "rm", ...vols], { encoding: "utf8" });
  }
  if (!has("--keep")) rmSync(dir, { recursive: true, force: true });
}

const summary = summarize(results);
const date = new Date().toISOString().slice(0, 10);
const md = renderMarkdown(results, summary, { date, mode: host ? "host (this machine)" : "container sandbox; seed and probe only, no repair agent" });
const out = flag("--out");
if (out) {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `bootstrap-corpus-${date}.json`), `${JSON.stringify({ date, summary, results }, null, 2)}\n`);
  writeFileSync(join(out, `bootstrap-corpus-${date}.md`), md);
}
process.stdout.write(`${md}\n`);
