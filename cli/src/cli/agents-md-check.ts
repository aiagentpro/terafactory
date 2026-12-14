// What AGENTS.md tells the builder against the loop (ADR-072,
// FR-EXEC-01, design.md §6): AGENTS.md is put whole into every builder
// prompt, so a process rule from another pipeline ("one PR per epic",
// "commit and push when done") gives the agent two masters. Fixed patterns
// find such lines; nothing here edits the file and no model judges it.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { DoctorCheck } from "./doctor.ts";

// About 4,000 tokens: past this, AGENTS.md crowds out the ticket in every attempt's prompt.
export const AGENTS_MD_PROMPT_BYTES = 16_000;
// How many of the largest sections a size finding names.
const LARGEST_SECTIONS = 3;
// terafactory's own block in AGENTS.md (init), which agrees with the loop by construction.
const OWN_BLOCK = /<!-- terafactory:start -->[\s\S]*?<!-- terafactory:end -->/;
// A line that forbids what it names is not an instruction to do it.
const PROHIBITION = /\b(never|do not|don't|must not|banned|forbidden|not allowed)\b/i;

interface Rule {
  readonly pattern: RegExp;
  readonly why: string;
  /** Matches only when the line does not forbid what it names. */
  readonly unlessForbidden?: boolean;
}

const RULES: readonly Rule[] = [
  { pattern: /\b(one|a single)\s+branch\s+(per|for each|for every)\s+(epic|sprint|story|feature)\b|\bbranch(es)?\s+per\s+(epic|sprint)\b/i, why: "the loop makes one branch per ticket" },
  { pattern: /\b(one|a single)\s+(PR|pull request)s?\s+(per|for each|for every)\s+(epic|sprint|feature)\b|\b(PR|pull request)s?\s+per\s+(epic|sprint)\b/i, why: "the loop opens one pull request per ticket" },
  { pattern: /\b(one|a single)\s+commit\s+(per|for each|for every)\s+(story|ticket|task)\b/i, why: "the loop makes the commits, one per attempt (ADR-062)" },
  { pattern: /\b(commit|push)\b[^.]*\b(your|the|all)\s+(changes|work|code)\b|\bgit\s+(commit|push)\b|\b(open|create|raise)\s+(a|the)\s+(PR|pull request)\b/i, why: "the loop commits, pushes and opens pull requests itself; the agent never does (ADR-062)", unlessForbidden: true },
  { pattern: /\b(PR|pull request)s?\s+target\b|\btarget\s+branch\s+(is|should be)\b/i, why: "the loop opens each pull request against project.default_base" },
  { pattern: /\bPhase\s+\d+\b|\b[A-Z][a-z]+\s+Agent\b(?=\s+(updates|writes|runs|owns|reviews|creates|merges|ships))/, why: "it names a role or phase of another pipeline; terafactory's stations are the builder and the inspector" },
];

/** One check per line of AGENTS.md (outside terafactory's own block) that contradicts the loop, and one when it is too large for the prompt. */
export function agentsMdChecks(consumerRoot: string): DoctorCheck[] {
  const path = join(consumerRoot, "AGENTS.md");
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  // The own block is blanked, not removed, so line numbers stay those of the file.
  const theirs = text.replace(OWN_BLOCK, (block) => block.replace(/[^\n]/g, ""));
  const checks: DoctorCheck[] = [];
  theirs.split("\n").forEach((line, i) => {
    const rule = RULES.find((r) => r.pattern.test(line) && !(r.unlessForbidden && PROHIBITION.test(line)));
    // About what the agent is told, not whether the environment works: it never blocks Repair environment.
    if (rule) checks.push({ name: `AGENTS.md line ${i + 1} contradicts the loop`, ok: false, advisory: true, detail: `"${line.trim().slice(0, 160)}": ${rule.why}. Remove or reword it; the builder reads this file on every attempt.` });
  });
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > AGENTS_MD_PROMPT_BYTES) {
    checks.push({ name: "AGENTS.md size in the prompt", ok: true, detail: `${bytes} bytes, past ${AGENTS_MD_PROMPT_BYTES}: it is sent whole on every attempt. Largest sections: ${largestSections(text).join(", ")}.` });
  }
  return checks;
}

/** The `##` sections of `text` by size, largest first, as `"Heading" (n bytes)`. */
function largestSections(text: string): string[] {
  const sections = text.split(/^(?=## )/m).filter((s) => s.startsWith("## "));
  return sections
    .map((s) => ({ heading: s.slice(3, s.indexOf("\n") === -1 ? undefined : s.indexOf("\n")).trim(), bytes: Buffer.byteLength(s, "utf8") }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, LARGEST_SECTIONS)
    .map((s) => `"${s.heading}" (${s.bytes} bytes)`);
}
