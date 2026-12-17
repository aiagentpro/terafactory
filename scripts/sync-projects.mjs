// Keeps the "More open-source projects" table in the README in step with the owner's public repositories.
// Usage: node scripts/sync-projects.mjs [--owner <login>] [--check]
//   no flag  rewrites the table between the projects markers in README.md
//   --check  exits 1 when the table is out of date and writes nothing
// The owner defaults to the one in package.json's repository URL. GITHUB_TOKEN is used when set (rate limit only).
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const START = "<!-- projects:start (written by scripts/sync-projects.mjs; edit the script, not the table) -->";
export const END = "<!-- projects:end -->";
/** Repositories that are packaging or profile plumbing, not projects a reader would look for. */
const PLUMBING = /^(homebrew-|scoop-)/;
const MAX_DESCRIPTION = 300;

/** Public, original, active repositories with a description, other than this one and the owner's profile page. */
export function selectProjects(repos, { owner, self }) {
  return repos
    .filter((r) => !r.fork && !r.archived && !r.private && !r.disabled)
    .filter((r) => r.name !== self && r.name.toLowerCase() !== owner.toLowerCase() && !PLUMBING.test(r.name))
    .filter((r) => typeof r.description === "string" && r.description.trim() !== "")
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** One line of untrusted text made safe for a table cell. */
function cell(text) {
  const flat = text.replace(/\s+/g, " ").replace(/[|<>]/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > MAX_DESCRIPTION ? `${flat.slice(0, MAX_DESCRIPTION - 1).trimEnd()}…` : flat;
}

export function renderProjects(projects) {
  if (projects.length === 0) return "_None listed yet._";
  const rows = projects.map((r) => `| [${r.name}](${r.html_url}) | ${cell(r.description)} | ${r.language ?? ""} |`);
  return ["| Project | What it is | Language |", "|---|---|---|", ...rows].join("\n");
}

export function replaceBlock(markdown, table) {
  const from = markdown.indexOf(START);
  const to = markdown.indexOf(END);
  if (from === -1 || to === -1 || to < from) throw new Error("README.md has no projects markers");
  return `${markdown.slice(0, from + START.length)}\n\n${table}\n\n${markdown.slice(to)}`;
}

async function fetchRepos(owner) {
  const headers = { accept: "application/vnd.github+json", "user-agent": "terafactory-sync-projects" };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const repos = [];
  for (let page = 1; ; page++) {
    const res = await fetch(`https://api.github.com/users/${encodeURIComponent(owner)}/repos?type=owner&per_page=100&page=${page}`, { headers });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${owner}'s repositories`);
    const batch = await res.json();
    repos.push(...batch);
    if (batch.length < 100) return repos;
  }
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const [, owner0, self] = /github\.com[/:]([^/]+)\/([^/.]+)/.exec(pkg.repository?.url ?? pkg.repository ?? "") ?? [];
  const owner = args.includes("--owner") ? args[args.indexOf("--owner") + 1] : owner0;
  if (!owner || !self) throw new Error("No owner: pass --owner or set repository.url in package.json");
  const file = join(root, "README.md");
  const current = readFileSync(file, "utf8");
  const next = replaceBlock(current, renderProjects(selectProjects(await fetchRepos(owner), { owner, self })));
  if (next === current) return console.log("README.md projects table is up to date.");
  if (args.includes("--check")) {
    console.error("README.md projects table is out of date; run: node scripts/sync-projects.mjs");
    process.exit(1);
  }
  writeFileSync(file, next);
  console.log("README.md projects table updated.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
