// Whether a project's sandbox has what its checks call. Once its
// toolchain image is built, and again whenever the image or the checks
// change, one container of that image (no network, no repository) is asked
// for each program the project's checks and its holdout runners call. The
// answer is kept beside the project's runtime and shown on Settings, so a
// missing program is seen before the first ticket, not as that ticket's
// environment stop.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { toolsOf } from "../../config/checks.ts";
import { atomicWriteFileSync } from "../atomic-write.ts";
import { runtimeDir } from "../runtime-state.ts";

const READINESS_FILE = "sandbox-readiness.json";
// Asking a container for a few programs takes seconds; longer means Docker is not answering.
const PROBE_TIMEOUT_MS = 60_000;
// A program name as toolsOf gives it: safe to put in the probe's shell.
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/** What the sandbox was found to have, for one image and one set of programs. */
export interface SandboxReadiness {
  readonly schema_version: 1;
  /** The image asked (its id or reference) and what was asked of it, so a change of either asks again. */
  readonly image: string;
  readonly asked_digest: string;
  readonly checked_at: string;
  /** Every program asked for, and those the image does not have. */
  readonly tools: readonly string[];
  readonly missing: readonly string[];
  /** Docker could not answer: nothing is known. */
  readonly failure?: string;
}

/** The programs a project's checks and holdout runners call, sorted: what its sandbox must have. */
export function toolsNeeded(checks: readonly string[], runners: readonly string[]): string[] {
  return [...new Set([...checks, ...runners].flatMap(toolsOf).filter((t) => TOOL_NAME.test(t)))].sort();
}

/** The last answer kept for the project at `consumerRoot`, or null. */
export function readReadiness(consumerRoot: string): SandboxReadiness | null {
  const path = join(runtimeDir(consumerRoot), READINESS_FILE);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as SandboxReadiness) : null;
}

/**
 * Asks `image` for each of `tools`, unless the kept answer is for the same
 * image and the same programs, and keeps the answer. Never throws: Docker
 * not answering is kept as a failure, which says nothing is known.
 */
export function checkReadiness(consumerRoot: string, image: string, tools: readonly string[], docker = "docker", env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()): SandboxReadiness {
  const asked = createHash("sha256").update(tools.join("\n")).digest("hex").slice(0, 16);
  const kept = readReadiness(consumerRoot);
  if (kept && kept.image === image && kept.asked_digest === asked && !kept.failure) return kept;
  const script = tools.map((t) => `command -v '${t}' >/dev/null 2>&1 || echo 'missing:${t}'`).join("; ") || "true";
  const r = spawnSync(docker, ["run", "--rm", "--network", "none", "--entrypoint", "sh", image, "-c", script], { encoding: "utf8", timeout: PROBE_TIMEOUT_MS, env });
  const answered = r.status === 0 && !r.error;
  const missing = answered ? (r.stdout ?? "").split("\n").map((l) => /^missing:(.+)$/.exec(l.trim())?.[1]).filter((t): t is string => t !== undefined) : [];
  const result: SandboxReadiness = {
    schema_version: 1, image, asked_digest: asked, checked_at: now().toISOString(), tools: [...tools], missing,
    ...(answered ? {} : { failure: `${(r.stderr ?? "").trim().split("\n").at(-1) || r.error?.message || `docker exited ${r.status}`}`.slice(0, 300) }),
  };
  mkdirSync(runtimeDir(consumerRoot), { recursive: true });
  atomicWriteFileSync(join(runtimeDir(consumerRoot), READINESS_FILE), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}
