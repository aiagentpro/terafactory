#!/usr/bin/env node
// A stand-in for `aws` (tests) that plays ECS on Fargate and S3:
// S3 objects are files under FAKE_AWS_STATE/s3; `ecs run-task` runs the
// override's container command right here, with its environment and a PATH
// whose `aws` and `terafactory` are this fake and the CLI under test; the
// task definition and security groups come from FAKE_AWS_TASKDEF / FAKE_AWS_SGS.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

const state = process.env.FAKE_AWS_STATE;
const all = process.argv.slice(2);
appendFileSync(join(state, "calls.jsonl"), JSON.stringify(all) + "\n");
const args = all.filter((a, i) => !["--region", "--profile", "--output"].includes(a) && !["--region", "--profile", "--output"].includes(all[i - 1]));
const flag = (n) => args[args.indexOf(n) + 1];
const object = (uri) => join(state, "s3", uri.replace(/^s3:\/\//, ""));
const tasks = join(state, "tasks.json");

if (args[0] === "sts") { if (process.env.FAKE_AWS_NO_CREDS) { console.error("Unable to locate credentials"); process.exit(255); } console.log(JSON.stringify({ Account: "123456789012" })); process.exit(0); }
if (args[0] === "ecs" && args[1] === "describe-task-definition") { console.log(process.env.FAKE_AWS_TASKDEF); process.exit(0); }
if (args[0] === "ec2") { console.log(process.env.FAKE_AWS_SGS); process.exit(0); }
if (args[0] === "s3" && args[1] === "cp") {
  const [from, to] = [args[2], args[3]];
  if (from === "-") { mkdirSync(dirname(object(to)), { recursive: true }); writeFileSync(object(to), readFileSync(0)); process.exit(0); }
  if (!existsSync(object(from))) { console.error(`NoSuchKey ${from}`); process.exit(1); }
  if (to === "-") { process.stdout.write(readFileSync(object(from))); process.exit(0); }
  writeFileSync(to, readFileSync(object(from)));
  process.exit(0);
}
if (args[0] === "s3" && args[1] === "rm") { rmSync(object(args[args.length - 1]), { recursive: true, force: true }); process.exit(0); }
if (args[0] === "ecs" && args[1] === "run-task") {
  const override = JSON.parse(flag("--overrides")).containerOverrides[0];
  const env = { PATH: process.env.FAKE_AWS_PATH, HOME: process.env.HOME, FAKE_AWS_STATE: state };
  for (const e of override.environment) env[e.name] = e.value;
  const r = spawnSync(override.command[0], override.command.slice(1), { env, encoding: "utf8" });
  if (r.status !== 0) process.stderr.write(r.stderr);
  const list = existsSync(tasks) ? JSON.parse(readFileSync(tasks, "utf8")) : [];
  const taskArn = `arn:aws:ecs:eu-west-1:123456789012:task/tera/${list.length + 1}`;
  list.push({ taskArn, exitCode: r.status, name: override.name });
  writeFileSync(tasks, JSON.stringify(list));
  console.log(JSON.stringify({ tasks: [{ taskArn }] }));
  process.exit(0);
}
if (args[0] === "ecs" && args[1] === "describe-tasks") {
  const t = JSON.parse(readFileSync(tasks, "utf8")).find((x) => x.taskArn === flag("--tasks"));
  console.log(JSON.stringify({ tasks: [{ lastStatus: "STOPPED", containers: [{ name: t.name, exitCode: t.exitCode }] }] }));
  process.exit(0);
}
if (args[0] === "ecs" && args[1] === "stop-task") process.exit(0);
console.error(`fake aws: unhandled ${args.join(" ")}`);
process.exit(2);
