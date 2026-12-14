// The real-agent smoke run before each release or demo. The
// scripted test suite never runs a real agent on a real project, and every
// bug found on 2026-10-02 (blocker status, a secret false positive, invalid
// inspector rules, keeps as tests, CI that merged factory PRs) was invisible
// to it. This runs the installed terafactory, as a user has it, on:
//
//   fresh   a fresh copy of the reference project (examples/demo-spec), its
//           Ready ticket built by a real agent, inspected by another;
//   mature  a real repository with a tracker, CI and services (the testbed):
//           one small labelled ticket created in its tracker and taken in
//           through its running floor, as a person would.
//
// Each must end CERTIFIED, merged (by the factory, or by a person where the
// repository's policy has auto_merge off) and VERIFIED offline, or the
// run fails with the halt or verdict and its reason. Results are appended to
// docs/benchmarks/smoke.md. Maintainer tooling; never shipped.
//
// Usage:
//   node --import tsx scripts/smoke.ts [--only fresh|mature]
//     [--fresh-dir DIR] [--builder claude-code] [--inspector codex] [--models-from agentic.config.yaml]
//     [--mature-dir DIR] [--mature-project KEY | --mature-ticket KEY] [--floor-url URL]
//     [--timeout-minutes 45] [--report docs/benchmarks/smoke.md] [--packed-from SHA]

import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { backlogStatesFrom } from "../cli/src/loop/orchestrator.ts";
import { loadWorkflow } from "../cli/src/loop/workflow.ts";
import { modelLines, modelsFrom, type Models } from "./models.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
// A pass of the fresh project, or the testbed's line building one ticket: long enough for a real agent and its checks.
const DEFAULT_TIMEOUT_MINUTES = 45;
// How often the mature run reads the unit's events while the line works.
const POLL_MS = 10_000;
// The floor reads its tracker's backlog on a timer: a ticket created a moment ago may not be offered yet.
const INTAKE_WAIT_MS = 3 * 60_000;
// Marks a fresh directory this script made, so it never deletes anything else.
const MARKER = ".git/tera-smoke";

interface Options {
  readonly only: "fresh" | "mature" | null;
  readonly freshDir: string;
  readonly builder: string;
  readonly inspector: string | null;
  /** The models the fresh project asks for: --models-from, else the mature repository's own `factory.models`. */
  readonly models: Models;
  readonly matureDir: string | null;
  readonly matureProject: string | null;
  /** A ticket already in the mature repository's tracker, instead of creating one. */
  readonly matureTicket: string | null;
  readonly floorUrl: string;
  readonly timeoutMs: number;
  readonly report: string;
  /** The commit the installed build was packed from, as the maintainer packed it. */
  readonly packedFrom: string | null;
}

interface Outcome {
  readonly project: "fresh" | "mature";
  readonly unit: string;
  readonly ok: boolean;
  /** CERTIFIED and merged and VERIFIED, or what it ended as. */
  readonly ended: string;
  readonly minutes: number;
  readonly agents: string;
}

function option(args: readonly string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function parse(args: readonly string[]): Options {
  const only = option(args, "--only");
  if (only !== undefined && only !== "fresh" && only !== "mature") throw new Error("--only takes fresh or mature");
  return {
    only: (only as Options["only"]) ?? null,
    freshDir: resolve(option(args, "--fresh-dir") ?? join(homedir(), "code", "tera-demo", "smoke-fresh")),
    builder: option(args, "--builder") ?? "claude-code",
    inspector: option(args, "--inspector") ?? null,
    models: modelsOption(option(args, "--models-from") ?? (option(args, "--mature-dir") ? join(resolve(option(args, "--mature-dir")!), "agentic.config.yaml") : undefined)),
    matureDir: option(args, "--mature-dir") ? resolve(option(args, "--mature-dir")!) : null,
    matureProject: option(args, "--mature-project") ?? null,
    matureTicket: option(args, "--mature-ticket") ?? null,
    floorUrl: option(args, "--floor-url") ?? "http://127.0.0.1:7433",
    timeoutMs: Number(option(args, "--timeout-minutes") ?? DEFAULT_TIMEOUT_MINUTES) * 60_000,
    report: resolve(option(args, "--report") ?? join(REPO_ROOT, "docs", "benchmarks", "smoke.md")),
    packedFrom: option(args, "--packed-from") ?? null,
  };
}

const modelsOption = (path: string | undefined): Models => (path !== undefined && existsSync(path) ? modelsFrom(path) : {});

function run(cwd: string, cmd: string, args: readonly string[], timeoutMs = 120_000): { ok: boolean; out: string } {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** Every event of every run in a repository's factory, oldest first. */
function events(root: string): { type: string; unit_id: string | null; ts: string; payload: Record<string, unknown> }[] {
  const runs = join(root, ".terafactory", "runtime", "runs");
  if (!existsSync(runs)) return [];
  return readdirSync(runs).flatMap((r) => {
    const f = join(runs, r, "events.jsonl");
    return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as never) : [];
  }).sort((a: { ts: string }, b: { ts: string }) => a.ts.localeCompare(b.ts));
}

/** How a unit ended: CERTIFIED, merged (by the factory, or by a person where policy has auto_merge off) and its certificate VERIFIED offline; else what stopped it. */
function judge(root: string, unit: string, since: string): { ok: boolean; ended: string } {
  const mine = events(root).filter((e) => e.unit_id === unit && e.ts >= since);
  const halted = mine.filter((e) => e.type === "unit.halted").at(-1);
  if (halted) return { ok: false, ended: `halted ${String(halted.payload["halt_code"])}` };
  const decided = mine.filter((e) => e.type === "certify.decided").at(-1);
  if (!decided) return { ok: false, ended: "no certification decision" };
  if (decided.payload["verdict"] !== "CERTIFIED") return { ok: false, ended: `${String(decided.payload["verdict"])}: ${JSON.stringify(decided.payload["reasons"] ?? []).slice(0, 300)}` };
  const byPerson = mine.find((e) => e.type === "unit.merged");
  const merged = mine.some((e) => e.type === "merge.merged") ? "merged by the factory" : byPerson ? `merged by ${String(byPerson.payload["merged_by"] ?? "a person")}` : null;
  if (!merged) return { ok: false, ended: "CERTIFIED but not merged" };
  const id = String(decided.payload["certificate_id"]);
  const certs = join(root, ".terafactory", "certificates");
  const file = existsSync(certs) ? readdirSync(certs).map((c) => join(certs, c, `${id}.json`)).find((p) => existsSync(p)) : undefined;
  if (!file) return { ok: false, ended: `CERTIFIED and merged, but certificate ${id} is not in the repository` };
  const verified = run(root, "terafactory", ["certify", "verify", file]);
  return verified.ok && /VERIFIED/.test(verified.out) && !/NOT VERIFIED/.test(verified.out)
    ? { ok: true, ended: `CERTIFIED, ${merged}, VERIFIED` }
    : { ok: false, ended: `CERTIFIED and merged, but certify verify said: ${verified.out.trim().split("\n").at(-1)}` };
}

async function fresh(o: Options): Promise<Outcome> {
  const started = Date.now();
  if (existsSync(o.freshDir)) {
    if (!existsSync(join(o.freshDir, MARKER))) throw new Error(`${o.freshDir} exists and was not made by this script; pass another --fresh-dir`);
    rmSync(o.freshDir, { recursive: true, force: true });
  }
  mkdirSync(resolve(o.freshDir, ".."), { recursive: true });
  cpSync(join(REPO_ROOT, "examples", "demo-spec"), o.freshDir, { recursive: true });
  const config = join(o.freshDir, "agentic.config.yaml");
  let yaml = readFileSync(config, "utf8").replace(/^ {2}harness: none\b.*$/m, [`  harness: ${o.builder}`, ...modelLines(o.models)].join("\n"));
  if (o.inspector) {
    yaml = yaml.replace(/^ {2}auto_merge: true.*$/m, (line) => `${line}\n  stations:\n    schema_version: 1\n    inspector:\n      harness: ${o.inspector}\n      autonomy: medium\n      test_command: node --import tsx --test {file}`);
  }
  writeFileSync(config, yaml);
  for (const step of [["git", ["init", "-q", "-b", "main"]], ["git", ["add", "-A"]], ["git", ["commit", "-qm", "reference project"]]] as const) {
    const r = run(o.freshDir, step[0], step[1]);
    if (!r.ok) throw new Error(`${step[0]} ${step[1].join(" ")}: ${r.out}`);
  }
  writeFileSync(join(o.freshDir, MARKER), "");
  for (const step of [["signing", "init", "--commit"], ["doctor"]]) {
    const r = run(o.freshDir, "terafactory", step);
    if (!r.ok) return { project: "fresh", unit: "DEMO-1", ok: false, ended: `terafactory ${step.join(" ")} failed: ${r.out.trim().split("\n").slice(-3).join(" ")}`, minutes: 0, agents: agents(o) };
  }
  const since = new Date().toISOString();
  run(o.freshDir, "terafactory", ["run", "--once"], o.timeoutMs);
  const verdict = judge(o.freshDir, "DEMO-1", since);
  return { project: "fresh", unit: "DEMO-1", ...verdict, minutes: (Date.now() - started) / 60_000, agents: agents(o) };
}

const agents = (o: Options): string => `${o.builder} builds${o.inspector ? `, ${o.inspector} inspects` : ""}`;

/** Signs in to the running floor as the local operator; the session cookie. */
async function signIn(floorUrl: string): Promise<string> {
  const r = await fetch(`${floorUrl}/auth/local`, { method: "POST", body: new URLSearchParams({ user: "operator" }), redirect: "manual" });
  const cookie = r.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error(`could not sign in to the floor at ${floorUrl} (HTTP ${r.status}); is it running?`);
  return cookie;
}

async function mature(o: Options): Promise<Outcome> {
  if (!o.matureDir || (!o.matureProject && !o.matureTicket)) throw new Error("the mature run needs --mature-dir, and --mature-project or --mature-ticket");
  const started = Date.now();
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  const description = [
    "A smoke run of terafactory checks the whole line on this repository.",
    "",
    "Acceptance criteria",
    `- docs/terafactory-smoke.md exists and its last line is "Smoke run ${stamp}".`,
    "- No other file is changed.",
  ].join("\n");
  let key = o.matureTicket;
  if (!key) {
    const created = run(o.matureDir, "terafactory", ["adapter", "tracker", "tera_tracker_create_issue", o.matureProject!, "story", `terafactory smoke run ${stamp}`, description]);
    key = /"issue_key":"([^"]+)"/.exec(created.out)?.[1] ?? null;
    if (!key) throw new Error(`could not create the smoke ticket: ${created.out.trim().slice(0, 500)}`);
    // The floor offers only tickets in the repository's backlog states, which need not be where a new ticket starts.
    const backlog = backlogStatesFrom(loadWorkflow(join(o.matureDir, "WORKFLOW.md")))[0];
    if (backlog) {
      const moved = run(o.matureDir, "terafactory", ["adapter", "tracker", "tera_tracker_transition", key, backlog]);
      if (!moved.ok) throw new Error(`could not move ${key} to ${backlog}: ${moved.out.trim().slice(0, 500)}`);
    }
  }
  // A ticket the floor already took (a run resumed with --mature-ticket) is watched from its first event, not taken again.
  const taken = events(o.matureDir).find((e) => e.unit_id === key);
  const cookie = await signIn(o.floorUrl);
  const since = taken?.ts ?? new Date().toISOString();
  // A resumed run is timed from when the floor took the ticket, not from when this script started watching.
  const from = taken ? Date.parse(taken.ts) : started;
  const until = Date.now() + INTAKE_WAIT_MS;
  for (; !taken;) {
    const intake = await fetch(`${o.floorUrl}/api/actions/intake`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ key }) });
    if (intake.ok) break;
    const body = await intake.text();
    if (!body.includes("control.not_in_backlog") || Date.now() > until) throw new Error(`the floor refused the intake of ${key}: HTTP ${intake.status} ${body.slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  // The running line takes it on its next pass; wait for it to end one way or the other.
  const deadline = Date.now() + o.timeoutMs;
  while (Date.now() < deadline) {
    const mine = events(o.matureDir).filter((e) => e.unit_id === key && e.ts >= since);
    if (mine.some((e) => e.type === "unit.halted" || e.type === "merge.merged" || e.type === "unit.merged") || mine.some((e) => e.type === "certify.decided" && e.payload["verdict"] !== "CERTIFIED")) break;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  const verdict = Date.now() >= deadline ? { ok: false, ended: `not finished after ${o.timeoutMs / 60_000} minutes` } : judge(o.matureDir, key, since);
  return { project: "mature", unit: key, ...verdict, minutes: (Date.now() - from) / 60_000, agents: "as the repository's policy names" };
}

function record(o: Options, outcomes: readonly Outcome[]): void {
  // The installed build is what ran; the commit it was packed from is the maintainer's to give (--packed-from), never guessed from this checkout.
  const version = run(REPO_ROOT, "terafactory", ["--version"]).out.trim().split("\n")[0]?.replace(/^terafactory\s*/, "") ?? "";
  if (!existsSync(o.report)) {
    writeFileSync(o.report, "# Real-agent smoke runs\n\nWritten by `node --import tsx scripts/smoke.ts` before each release or demo. Each run must end CERTIFIED, merged by the factory and VERIFIED offline, on a fresh copy of the reference project and on a mature repository.\n\n| When | terafactory installed (packed from) | Project | Ticket | Agents | Ended | Minutes | Pass |\n|---|---|---|---|---|---|---|---|\n");
  }
  const when = new Date().toISOString().slice(0, 16).replace("T", " ");
  for (const x of outcomes) appendFileSync(o.report, `| ${when} | ${version}${o.packedFrom ? ` (${o.packedFrom})` : ""} | ${x.project} | ${x.unit} | ${x.agents} | ${x.ended.replace(/\|/g, "/")} | ${x.minutes.toFixed(1)} | ${x.ok ? "yes" : "**no**"} |\n`);
}

async function main(): Promise<void> {
  const o = parse(process.argv.slice(2));
  if (!run(REPO_ROOT, "terafactory", ["--help"]).ok) throw new Error("terafactory is not on PATH: install the build under test first (npm run try -- --install-only)");
  const outcomes: Outcome[] = [];
  // One project failing to run is that project's result; the other still runs and both are recorded.
  const attempt = async (project: Outcome["project"], go: () => Promise<Outcome>): Promise<void> => {
    try {
      outcomes.push(await go());
    } catch (err) {
      outcomes.push({ project, unit: "-", ok: false, ended: `could not run: ${err instanceof Error ? err.message : String(err)}`, minutes: 0, agents: project === "fresh" ? agents(o) : "as the repository's policy names" });
    }
  };
  if (o.only !== "mature") await attempt("fresh", () => fresh(o));
  if (o.only !== "fresh") await attempt("mature", () => mature(o));
  record(o, outcomes);
  for (const x of outcomes) process.stdout.write(`${x.project} ${x.unit}: ${x.ended} (${x.minutes.toFixed(1)} min)\n`);
  if (outcomes.some((x) => !x.ok)) process.exitCode = 1;
}

main().catch((err: unknown) => {
  process.stderr.write(`smoke: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
