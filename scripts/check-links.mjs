// Checks the Markdown a reader follows: relative links must resolve, and so must backticked repository paths.
// Usage: node scripts/check-links.mjs [file-or-dir ...]   (default: root *.md and docs/)
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** Top-level directories whose backticked paths are checked; others are prose, not references. */
const REPO_DIRS = ["cli", "factory", "docs", "tests", "examples", "scripts", "floor-client", "bench", ".github"];
/** Paths a build or a run creates, so a clean checkout lacks them. */
const GENERATED = [/^factory\/floor(\/|$)/, /^factory\/release(\/|$)/];
const SKIP_DIRS = new Set(["node_modules", ".git", "archive"]);

function markdownFiles(path) {
  const full = resolve(ROOT, path);
  if (statSync(full).isFile()) return [full];
  return readdirSync(full, { withFileTypes: true }).flatMap((e) => {
    if (SKIP_DIRS.has(e.name)) return [];
    const child = join(full, e.name);
    return e.isDirectory() ? markdownFiles(relative(ROOT, child)) : e.name.endsWith(".md") ? [child] : [];
  });
}

const targets = process.argv.slice(2);
const files = targets.length > 0
  ? targets.flatMap(markdownFiles)
  : [...readdirSync(ROOT).filter((n) => n.endsWith(".md")).map((n) => join(ROOT, n)), ...markdownFiles("docs")];

const problems = [];
for (const file of files) {
  const rel = relative(ROOT, file);
  // Fenced code is output and examples, not references.
  const text = readFileSync(file, "utf8").replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, (m) => m.replace(/[^\n]/g, ""));
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    for (const m of line.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = (m[1] ?? "").split("#")[0] ?? "";
      if (target === "" || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      if (!existsSync(resolve(dirname(file), target))) problems.push(`${rel}:${i + 1} broken link ${m[1]}`);
    }
    for (const m of line.matchAll(/`([^`\s]+)`/g)) {
      const token = (m[1] ?? "").replace(/[.,:;]$/, "");
      const top = token.split("/")[0] ?? "";
      if (!token.includes("/") || !REPO_DIRS.includes(top) || /[<>*{}$|()[\]]/.test(token)) continue;
      if (GENERATED.some((re) => re.test(token))) continue;
      if (!existsSync(resolve(ROOT, token))) problems.push(`${rel}:${i + 1} missing path ${token}`);
    }
  });
}

if (problems.length > 0) {
  process.stderr.write(`${problems.join("\n")}\n${problems.length} problem(s)\n`);
  process.exit(1);
}
process.stdout.write(`checked ${files.length} Markdown file(s): every relative link and repository path resolves\n`);
