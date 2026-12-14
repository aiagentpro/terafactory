#!/usr/bin/env node
// A stand-in for `gh` that plays GitHub Actions for the terafactory-session
// workflow (tests): `workflow run` runs the job right here — a fresh
// clone of the unit's branch from FAKE_GH_ORIGIN, then `terafactory session`
// or the gate's command, exactly as the workflow's steps do — and keeps the
// artifact for `run download`. The job never pushes, like the real one.
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { gunzipSync } from "node:zlib";

const state = process.env.FAKE_GH_STATE;
const runsFile = join(state, "runs.json");
const runs = existsSync(runsFile) ? JSON.parse(readFileSync(runsFile, "utf8")) : [];
const args = process.argv.slice(2);
appendFileSync(join(state, "calls.jsonl"), JSON.stringify(args) + "\n");
const flag = (name) => args[args.indexOf(name) + 1];

if (args[0] === "auth") process.exit(0);
if (args[0] === "repo") {
  console.log(JSON.stringify({ nameWithOwner: "acme/app", defaultBranchRef: { name: "main" } }));
  process.exit(0);
}
if (args[0] === "api") process.exit(process.env.FAKE_GH_NO_WORKFLOW ? 1 : 0);
if (args[0] === "workflow" && args[1] === "run") {
  const fields = {};
  args.forEach((a, i) => { if (a === "-f") { const kv = args[i + 1]; fields[kv.slice(0, kv.indexOf("="))] = kv.slice(kv.indexOf("=") + 1); } });
  const job = mkdtempSync(join(tmpdir(), "fake-gha-job-"));
  const checkout = join(job, "checkout");
  const out = join(job, "out");
  mkdirSync(out);
  spawnSync("git", ["clone", "-q", "--branch", fields.branch, process.env.FAKE_GH_ORIGIN, checkout]);
  const git = (...a) => spawnSync("git", a, { cwd: checkout });
  git("config", "user.name", "terafactory");
  git("config", "user.email", "t@t");
  if (fields.mode === "session") {
    writeFileSync(join(job, "prompt.md"), gunzipSync(Buffer.from(fields.prompt, "base64")));
    const r = spawnSync(process.execPath, [process.env.FAKE_GH_CLI, "session", "--unit", fields.unit, "--agent", fields.agent, "--prompt", join(job, "prompt.md"), "--out", out, "--policy-digest", fields.policy_digest], { cwd: checkout, encoding: "utf8" });
    if (r.status !== 0) { process.stderr.write(r.stderr); process.exit(1); }
  } else {
    if (fields.files) spawnSync("tar", ["-xf", "-"], { cwd: checkout, input: gunzipSync(Buffer.from(fields.files, "base64")) });
    const r = spawnSync("bash", ["-c", fields.command], { cwd: checkout, encoding: "utf8" });
    writeFileSync(join(out, "output"), `${r.stdout}${r.stderr}`);
    writeFileSync(join(out, "exit_code"), String(r.status));
  }
  runs.unshift({ databaseId: 1000 + runs.length, displayTitle: `terafactory ${fields.request}`, artifact: `tera-session-${fields.request}`, out, fields });
  writeFileSync(runsFile, JSON.stringify(runs));
  process.exit(0);
}
if (args[0] === "run" && args[1] === "list") {
  console.log(JSON.stringify(runs.map((r) => ({ databaseId: r.databaseId, displayTitle: r.displayTitle }))));
  process.exit(0);
}
if (args[0] === "run" && args[1] === "view") {
  console.log(JSON.stringify({ status: "completed", conclusion: "success" }));
  process.exit(0);
}
if (args[0] === "run" && args[1] === "download") {
  const run = runs.find((r) => String(r.databaseId) === args[2] && r.artifact === flag("-n"));
  if (!run) process.exit(1);
  cpSync(run.out, flag("-D"), { recursive: true });
  process.exit(0);
}
if (args[0] === "run" && args[1] === "cancel") process.exit(0);
process.stderr.write(`fake gh: unhandled ${args.join(" ")}\n`);
process.exit(2);
