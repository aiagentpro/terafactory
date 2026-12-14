// `terafactory index` (FR-AUDIT-01, FR-CERT-04, design.md §9.13):
// one read-only index of the certificates and audit chains of a declared
// list of repositories, searched, verified and exported for an auditor.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { buildIndexExport, IndexError, listCertificates, loadRepositories, repositoriesAt, verifyChains, verifyEntry, verifyIndexExport, type IndexEntry, type IndexFilters, type IndexedRepository } from "../audit/certificate-index.ts";
import { newTraceId } from "../runtime/runtime-state.ts";

const HELP = `terafactory index — one index of certificates and audit chains across repositories

Usage:
  terafactory index (--repo <dir> ... | --repos <file.yaml>)
                    [--ticket <id>] [--commit <sha>] [--agent <id>]
                    [--verdict CERTIFIED|NOT_CERTIFIED|FAILED]
                    [--verify] [--export <file.json>] [--json]
  terafactory index verify <file.json>

Reads each repository's own certificates, provenance records and audit
chains — nothing is copied or hosted elsewhere — and lists every
certificate with its ticket, commit, agent and verdict. --repos is a file
matching index-repositories.schema.yaml; --repo may repeat. --verify checks
each certificate as \`certify verify\` does against its own repository's
trusted keyring and evidence, and each chain as \`audit verify\` does.
--export verifies and writes the index, with each certificate, its
provenance record, each repository's public keyring and its chains, as one
JSON file; \`index verify <file>\` checks that file offline, anywhere.

Exit status: 0 listed / all verified, 1 a certificate refused or a chain
broken, 2 error, 64 usage.
`;

const EXIT_OK = 0;
const EXIT_REFUSED = 1;
const EXIT_ERROR = 2;
const EXIT_USAGE = 64;
const VERDICTS: readonly string[] = ["CERTIFIED", "NOT_CERTIFIED", "FAILED"];

function flag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function flags(args: readonly string[], name: string): string[] {
  return args.flatMap((a, i) => (a === name && i + 1 < args.length ? [args[i + 1]!] : []));
}

function filtersOf(args: readonly string[]): IndexFilters | string {
  const verdict = flag(args, "--verdict");
  if (verdict !== undefined && !VERDICTS.includes(verdict)) return `--verdict takes ${VERDICTS.join(", ")}`;
  const commit = flag(args, "--commit")?.toLowerCase();
  if (commit !== undefined && !/^[0-9a-f]{1,40}$/.test(commit)) return "--commit takes a commit sha or its prefix";
  const ticket = flag(args, "--ticket");
  const agent = flag(args, "--agent");
  return { ...(ticket ? { ticket } : {}), ...(commit ? { commit } : {}), ...(agent ? { agent } : {}), ...(verdict ? { verdict: verdict as NonNullable<IndexFilters["verdict"]> } : {}) };
}

const row = (e: IndexEntry): string =>
  `${e.repository}  ${e.ticket ?? "-"}  ${e.commit?.slice(0, 12) ?? "-"}  ${e.agent ?? "-"}  ${e.verdict ?? "unreadable"}  ${e.certificate_id ?? e.path}`;

/** Lists, verifies or exports the index; see HELP. Returns the exit status; never throws for a refused certificate or a broken chain. */
export async function runIndexCommand(args: readonly string[], cwd: string = process.cwd(), now: Date = new Date()): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) return process.stdout.write(HELP), EXIT_OK;
  if (args[0] === "verify") return verifyExportFile(args[1], cwd);
  const filters = filtersOf(args);
  const reposFile = flag(args, "--repos");
  const dirs = flags(args, "--repo");
  if (typeof filters === "string" || (reposFile === undefined) === (dirs.length === 0)) {
    process.stderr.write(typeof filters === "string" ? `terafactory index: ${filters}\n` : HELP);
    return EXIT_USAGE;
  }
  let repos: IndexedRepository[];
  try {
    repos = reposFile !== undefined ? loadRepositories(resolve(cwd, reposFile)) : repositoriesAt(dirs.map((d) => resolve(cwd, d)));
  } catch (cause) {
    if (!(cause instanceof IndexError)) throw cause;
    process.stderr.write(`terafactory index: ${cause.failure_mode}: ${cause.message}\n`);
    return EXIT_USAGE;
  }
  const out = flag(args, "--export");
  try {
    if (out !== undefined) return writeExport(repos, filters, resolve(cwd, out), now);
    const verify = args.includes("--verify");
    const entries: IndexEntry[] = [];
    for (const repo of repos) for (const e of listCertificates(repo, filters)) entries.push(verify ? await verifyEntry(repo, e) : e);
    const chains = verify ? repos.flatMap((r) => verifyChains(r.name, r.root)) : [];
    if (args.includes("--json")) {
      process.stdout.write(`${JSON.stringify({ certificates: entries.map(({ certificate: _c, provenance: _p, verified, detail, ...e }) => (verify ? { ...e, verified, detail } : e)), ...(verify ? { chains } : {}) }, null, 2)}\n`);
    } else {
      for (const e of entries) process.stdout.write(`${row(e)}${verify ? `  ${e.verified ? "VERIFIED" : "REFUSED"} — ${e.detail}` : ""}\n`);
      for (const c of chains) process.stdout.write(`${c.repository}  ${c.chain}  ${c.ok ? "intact" : "BROKEN"} — ${c.detail}\n`);
      process.stdout.write(`${entries.length} certificate(s) in ${repos.length} repositories${verify ? `; ${entries.filter((e) => !e.verified).length} refused, ${chains.filter((c) => !c.ok).length} chain(s) broken` : ""}\n`);
    }
    return verify && (entries.some((e) => !e.verified) || chains.some((c) => !c.ok)) ? EXIT_REFUSED : EXIT_OK;
  } catch (cause) {
    process.stderr.write(`terafactory index: ${(cause as { failure_mode?: string }).failure_mode ?? "index.error"}: ${(cause as Error).message}\n`);
    return EXIT_ERROR;
  }
}

async function writeExport(repos: readonly IndexedRepository[], filters: IndexFilters, path: string, now: Date): Promise<number> {
  const doc = await buildIndexExport(repos, filters, { indexId: `index-${newTraceId()}`, now });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
  const refused = doc.certificates.filter((e) => !e.verified);
  for (const e of refused) process.stdout.write(`REFUSED ${row(e)} — ${e.detail}\n`);
  process.stdout.write(`Exported ${path}: ${doc.certificates.length} certificate(s) from ${repos.length} repositories, ${refused.length} refused. Check it offline with \`terafactory index verify ${path}\`.\n`);
  return refused.length > 0 ? EXIT_REFUSED : EXIT_OK;
}

async function verifyExportFile(file: string | undefined, cwd: string): Promise<number> {
  if (!file) return process.stderr.write(HELP), EXIT_USAGE;
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(resolve(cwd, file), "utf8"));
  } catch (cause) {
    process.stderr.write(`terafactory index verify: ${file}: ${(cause as Error).message}\n`);
    return EXIT_ERROR;
  }
  const findings = await verifyIndexExport(doc);
  for (const f of findings) process.stdout.write(`${f.ok ? "ok  " : "FAIL"} ${f.check}: ${f.detail}\n`);
  const ok = findings.every((f) => f.ok);
  process.stdout.write(ok ? "terafactory index verify: VERIFIED\n" : "terafactory index verify: NOT VERIFIED\n");
  return ok ? EXIT_OK : EXIT_REFUSED;
}
