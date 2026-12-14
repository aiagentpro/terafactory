// A hosted project set up before ADR-090 keeps working: the first
// time the platform reads it, its settings, workflow and notes are taken in
// (keepRepositorySettings), its keyring too, wherever setup left it, and a
// checkout left on setup's policy branch goes back to the default branch, so
// the line runs on what the repository holds. The open setup pull request is
// left for its author to close; the floor says it is no longer needed.
// A project whose secrets: none came from setup's template, never from a
// person, takes the platform's default secret scanning once.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { parse as parseYaml } from "yaml";

import { keepSigningKeyring } from "../certify/signing-setup.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { configPathFor, settingsHistory, settingsManaged, settingsVersionText } from "../config/managed-settings.ts";
import { deleteYamlPath } from "../config/yaml-edit.ts";
import { currentBranch, defaultBase, isPolicyBranch } from "./config-commit.ts";
import { keepRepositorySettings, recordSettingsChange } from "./settings-history.ts";

// Local git on the checkout; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;

/** Takes a hosted checkout in as ADR-090 keeps it; a no-op off the platform and once done. */
export function adoptHostedProject(checkout: string, env: NodeJS.ProcessEnv = process.env): void {
  keepRepositorySettings(checkout, env);
  if (!settingsManaged(checkout, env)) return;
  keepSigningKeyring(checkout);
  adoptSecretsDefault(checkout, env);
  const branch = currentBranch(checkout);
  if (!isPolicyBranch(branch)) return;
  // Only with nothing uncommitted: a change someone made by hand is never thrown away.
  const clean = spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: checkout, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (clean.status !== 0 || clean.stdout.trim() !== "") return;
  const base = defaultBase(checkout);
  const moved = spawnSync("git", ["checkout", "-q", base], { cwd: checkout, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (moved.status !== 0) process.stderr.write(`${JSON.stringify({ event: "platform.adoption_checkout_failed", checkout, branch, base, failure_mode: "git.checkout_failed", detail: (moved.stderr ?? "").trim().split("\n")[0] })}\n`);
}

// Every version kept, however many: who chose a scanner may be far back.
const ALL_VERSIONS = Number.MAX_SAFE_INTEGER;
const secretsIn = (text: string | null): unknown => (parseYaml(text ?? "") as { security?: { secrets?: unknown } } | null)?.security?.secrets;

/**
 * A kept project whose settings say secrets: none only because setup's
 * template did loses that line, as a version by terafactory, so
 * the platform's default applies (ADR-117 D5). A none a person saved, in any
 * version, stands; once removed there is nothing left to do.
 */
export function adoptSecretsDefault(checkout: string, env: NodeJS.ProcessEnv = process.env): void {
  const file = configPathFor(checkout, env);
  const text = readFileSync(file, "utf8");
  if (secretsIn(text) !== "none") return;
  // Each person's version against the one before it, read by number: a version 1 from before its record was kept still counts.
  const chosen = settingsHistory(checkout, ALL_VERSIONS, env).some((v) => v.changed_by !== "terafactory" && secretsIn(settingsVersionText(checkout, v.version, env)) !== secretsIn(settingsVersionText(checkout, v.version - 1, env)));
  if (chosen) return;
  atomicWriteFileSync(file, deleteYamlPath(text, ["security", "secrets"]));
  recordSettingsChange(checkout, "Secrets scanned by the platform's default: the none came from setup, not a choice", undefined, env);
}
