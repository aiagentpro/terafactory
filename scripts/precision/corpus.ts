// The precision benchmark's corpus: a small dependency-free
// JavaScript project, its tickets, a hidden judge per ticket and a reference
// solution that proves each judge passes. The judge is never in the
// workspace an agent works in; it is copied into a separate checkout of the
// agent's result only to grade it.

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

export const BENCH_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "bench", "precision");
// Benchmark v2: tickets where agents go wrong, each in three written forms.
export const BENCH_V2_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "bench", "precision-v2");
// A test file is judged in seconds; a hung one is a failure, not a hang.
const TEST_TIMEOUT_MS = 60_000;
// Local git on a small repository.
const GIT_TIMEOUT_MS = 30_000;

export type TicketClass = "feature" | "bugfix" | "removal" | "behaviour";

/** How a team writes a ticket: a one-line request, a vague one in plain words, or a detailed one with criteria. */
export type TicketForm = "one_line" | "vague" | "detailed";
export const TICKET_FORMS: readonly TicketForm[] = ["one_line", "vague", "detailed"];

export interface Ticket {
  readonly id: string;
  readonly class: TicketClass;
  /** Where the change belongs; anything under test/ is always in scope. */
  readonly scope: readonly string[];
  readonly title: string;
  readonly description: string;
  /** The form `description` is written in, for a ticket written several ways. */
  readonly form?: TicketForm;
  /** How an agent goes wrong on it (v2). */
  readonly trap?: string;
}

/**
 * The bench's tickets. A ticket written in several forms (v2) is one ticket
 * per form, sharing its id and judge; `forms` picks which.
 */
export function loadTickets(bench: string = BENCH_ROOT, forms: readonly TicketForm[] = TICKET_FORMS): Ticket[] {
  const doc = parseYaml(readFileSync(join(bench, "tickets.yaml"), "utf8")) as { tickets: (Omit<Ticket, "description" | "form"> & { description?: string; forms?: Record<TicketForm, string> })[] };
  return doc.tickets.flatMap(({ forms: written, description, ...t }) => (written
    ? forms.map((form) => ({ ...t, form, description: written[form].trim() }))
    : [{ ...t, description: (description ?? "").trim() }]));
}

export function git(cwd: string, ...args: string[]): string {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${run.stderr.trim()}`);
  return run.stdout.trim();
}

/** A fresh git repository holding the corpus, committed on `main`; returns its path and base commit. */
export function copyCorpus(parent?: string, bench: string = BENCH_ROOT): { readonly root: string; readonly base: string } {
  const root = mkdtempSync(join(parent ?? tmpdir(), "tera-precision-"));
  cpSync(join(bench, "corpus"), root, { recursive: true });
  git(root, "init", "-q", "-b", "main");
  // The repository's own identity: the loop's merges and rebases in it commit too, on hosts with none set globally.
  git(root, "config", "user.name", "bench");
  git(root, "config", "user.email", "bench@localhost");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "corpus");
  return { root, base: git(root, "rev-parse", "HEAD") };
}

/** Writes ticket `id`'s reference solution over the tree at `root`. */
export function applyReference(root: string, id: string, bench: string = BENCH_ROOT): void {
  const ref = join(bench, "reference", id);
  const deletions = join(ref, ".delete");
  if (existsSync(deletions)) for (const path of readFileSync(deletions, "utf8").split("\n").filter(Boolean)) rmSync(join(root, path), { force: true });
  cpSync(ref, root, { recursive: true, filter: (src) => !src.endsWith(".delete") });
}

/** Runs `node --test` on `paths` in `cwd`; passed when every test passed. */
function nodeTest(cwd: string, paths: readonly string[]): { readonly passed: boolean; readonly output: string } {
  // A run started from inside node's own test runner would otherwise report to it rather than exit with its own status.
  const env = { ...process.env };
  delete env["NODE_TEST_CONTEXT"];
  const run = spawnSync(process.execPath, ["--test", ...paths], { cwd, encoding: "utf8", timeout: TEST_TIMEOUT_MS, env });
  return { passed: run.status === 0, output: `${run.stdout}${run.stderr}` };
}

/** Ticket `id`'s hidden judge on the tree at `root`, copied in only for the run and removed after. */
export function judge(root: string, id: string, bench: string = BENCH_ROOT): { readonly passed: boolean; readonly output: string } {
  const dir = join(root, ".judge");
  mkdirSync(dir, { recursive: true });
  try {
    cpSync(join(bench, "judge", `${id}.test.js`), join(dir, `${id}.test.js`));
    return nodeTest(root, [join(".judge", `${id}.test.js`)]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The corpus's own test suite on the tree at `root`. */
export function suite(root: string): { readonly passed: boolean; readonly output: string } {
  // Named one by one: node 22's --test reads a directory as one module, and node 20 expands no glob.
  const files = readdirSync(join(root, "test")).filter((f) => f.endsWith(".test.js")).sort();
  return nodeTest(root, files.map((f) => join("test", f)));
}
