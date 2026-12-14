// Secret scan of an attempt's changes before they leave the machine
// (W12-AUDIT-002, FR-AUDIT-02, guardrails.md §5 `secret_detected`).
// Redaction protects what terafactory writes; this protects what the agent
// wrote — a credential committed to the branch is caught before the push.

import { spawnSync } from "node:child_process";

import { detectSecretKinds } from "../harness/redaction.ts";

// A local diff of one branch; 30s covers a cold, large repository.
const GIT_TIMEOUT_MS = 30_000;
// Diffs of generated or vendored trees can be large; beyond this the scan cannot vouch for the change.
const MAX_DIFF_BYTES = 64 * 1024 * 1024;

export interface SecretFinding {
  readonly file: string;
  /** `known_value` or a secret shape — never the secret itself. */
  readonly kinds: readonly string[];
}

export type SecretScan =
  | { readonly kind: "clean" }
  | { readonly kind: "found"; readonly findings: readonly SecretFinding[] }
  | { readonly kind: "unscannable"; readonly detail: string };

/** Scans the lines `HEAD` adds relative to its merge-base with `base`. */
export function scanBranchForSecrets(repoRoot: string, base: string): SecretScan {
  const diff = spawnSync("git", ["diff", "--no-color", "--no-ext-diff", "--unified=0", `${base}...HEAD`, "--"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_DIFF_BYTES,
  });
  if (diff.status !== 0 || diff.error) {
    return { kind: "unscannable", detail: `git diff ${base}...HEAD failed: ${(diff.stderr || diff.error?.message || String(diff.status)).trim()}` };
  }
  const added = new Map<string, string[]>();
  let file = "";
  for (const line of diff.stdout.split("\n")) {
    if (line.startsWith("+++ ")) file = line.replace(/^\+\+\+ (b\/)?/, "");
    else if (line.startsWith("+") && file !== "/dev/null") (added.get(file) ?? added.set(file, []).get(file)!).push(line.slice(1));
  }
  const findings = [...added].flatMap(([path, lines]) => {
    const kinds = detectSecretKinds(lines.join("\n"));
    return kinds.length > 0 ? [{ file: path, kinds }] : [];
  });
  return findings.length > 0 ? { kind: "found", findings } : { kind: "clean" };
}
