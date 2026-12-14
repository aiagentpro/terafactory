// The conformance corpus's measures (BOOT.5, docs/bootstrap-loop.md §13): one
// result per public repository, summarized per language, so "any kind of
// project" is a number that is tracked and not a claim. Pure functions: the
// harness (scripts/bootstrap-corpus.ts) runs the repositories; this says
// what the runs show.

import type { BootstrapOutcome } from "./types.ts";

export interface CorpusEntry {
  readonly id: string;
  readonly repo: string;
  /** The commit pinned, so a run is reproducible; a ref that has moved on is `corpus_stale`, not a failure. */
  readonly sha: string;
  readonly language: string;
  /** What kind of project: library, service, cli, monorepo, ... */
  readonly kind: string;
  readonly note?: string;
}

export type CorpusStatus = BootstrapOutcome | "corpus_stale" | "error";

export interface CorpusResult {
  readonly id: string;
  readonly language: string;
  readonly kind: string;
  readonly status: CorpusStatus;
  readonly execution?: "container" | "host";
  readonly iterations: number;
  readonly duration_ms: number;
  readonly workspaces: number;
  /** What each workspace's steps came to, "dir: install pass, test tests_failed". */
  readonly steps: readonly string[];
  readonly reasons: readonly string[];
  /** Failure signatures of the steps that did not pass, for ranking. */
  readonly signatures: readonly string[];
  readonly findings: readonly string[];
  readonly tests_ran: boolean | null;
  readonly detail?: string;
  /** The end of each step that did not run, so the next fix is read from evidence and not guessed. */
  readonly broken?: readonly { readonly workspace: string; readonly step: string; readonly tail: string }[];
}

export interface LanguageSummary {
  readonly language: string;
  readonly total: number;
  readonly proven: number;
  readonly by_status: Readonly<Record<string, number>>;
  /** Share proven of the repositories that could be run (stale and errored ones are not counted against the product). */
  readonly rate: number | null;
  readonly median_duration_ms: number | null;
}

export interface CorpusSummary {
  readonly total: number;
  readonly proven: number;
  readonly rate: number | null;
  readonly by_language: readonly LanguageSummary[];
  /** The failure signatures most repositories share, with the repositories behind each. */
  readonly top_signatures: readonly { readonly signature: string; readonly count: number; readonly repos: readonly string[] }[];
  readonly by_status: Readonly<Record<string, number>>;
}

const isProven = (s: CorpusStatus): boolean => s === "green" || s === "green_with_baseline";
// A repository that could not be fetched or whose commit is gone says nothing about the product.
const countable = (r: CorpusResult): boolean => r.status !== "corpus_stale" && r.status !== "error";

const median = (xs: readonly number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
};

const tally = (xs: readonly string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const x of xs) out[x] = (out[x] ?? 0) + 1;
  return out;
};

export function summarize(results: readonly CorpusResult[], topN = 5): CorpusSummary {
  const languages = [...new Set(results.map((r) => r.language))].sort();
  const by_language: LanguageSummary[] = languages.map((language) => {
    const rs = results.filter((r) => r.language === language);
    const run = rs.filter(countable);
    const proven = run.filter((r) => isProven(r.status)).length;
    return { language, total: rs.length, proven, by_status: tally(rs.map((r) => r.status)), rate: run.length === 0 ? null : proven / run.length, median_duration_ms: median(run.map((r) => r.duration_ms)) };
  });
  const run = results.filter(countable);
  const proven = run.filter((r) => isProven(r.status)).length;
  const sigs = new Map<string, Set<string>>();
  for (const r of results) for (const s of r.signatures) (sigs.get(s) ?? sigs.set(s, new Set()).get(s)!).add(r.id);
  const top_signatures = [...sigs]
    .map(([signature, repos]) => ({ signature, count: repos.size, repos: [...repos].sort() }))
    .sort((a, b) => b.count - a.count || a.signature.localeCompare(b.signature))
    .slice(0, topN);
  return { total: results.length, proven, rate: run.length === 0 ? null : proven / run.length, by_language, top_signatures, by_status: tally(results.map((r) => r.status)) };
}

const pct = (r: number | null): string => (r === null ? "n/a" : `${Math.round(r * 100)}%`);
const secs = (ms: number | null): string => (ms === null ? "n/a" : `${Math.round(ms / 1000)}s`);

/** The report a person reads: the number per language, what failed most, and each repository's line. */
export function renderMarkdown(results: readonly CorpusResult[], s: CorpusSummary, meta: { readonly date: string; readonly mode: string }): string {
  const lines = [
    `# Bootstrap conformance corpus (${meta.date})`, "",
    `Mode: ${meta.mode}. ${s.total} repositories; ${s.proven} proven unattended (${pct(s.rate)} of those that could be run).`,
    "A repository is proven when its own install, build and tests run in the sandbox and agree (`green`, or `green_with_baseline` for a red base).", "",
    "## By language", "", "| Language | Repos | Proven | Rate | Median time | Outcomes |", "|---|---|---|---|---|---|",
    ...s.by_language.map((l) => `| ${l.language} | ${l.total} | ${l.proven} | ${pct(l.rate)} | ${secs(l.median_duration_ms)} | ${Object.entries(l.by_status).map(([k, v]) => `${k} ${v}`).join(", ")} |`), "",
    "## What failed most", "",
    ...(s.top_signatures.length === 0 ? ["Nothing failed."] : s.top_signatures.map((t) => `- ${t.count}× \`${t.signature}\` (${t.repos.join(", ")})`)), "",
    "## Repositories", "", "| Repo | Language | Outcome | Time | Steps |", "|---|---|---|---|---|",
    ...results.map((r) => `| ${r.id} | ${r.language} | ${r.status}${r.detail ? ` (${r.detail.slice(0, 60)})` : ""} | ${secs(r.duration_ms)} | ${r.steps.join("; ").slice(0, 160)} |`), "",
  ];
  return lines.join("\n");
}
