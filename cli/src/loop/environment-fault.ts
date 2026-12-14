// Whether a hidden test failed because its environment could not run the
// change, not because the change is wrong (QA 2026-10-09..16: about half of
// what the builder was told were such failures). Two classes, each read from
// the runtime's own words rather than from any one incident: a dependency
// the project declares that was not installed where the test ran, and a host
// the test could not resolve. A dependency the project does not declare is
// the change's to declare, so it stays the builder's.

import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import { testFailure } from "./test-failure.ts";

export type EnvironmentFault =
  | { readonly reason: "dependency_missing"; readonly dependency: string }
  | { readonly reason: "host_unreachable"; readonly host: string };

// Each runtime's words for a dependency it could not load: Node and tsc, Python, the JVM, .NET, Go, Ruby. A relative or absolute path is a file, not a dependency.
const UNRESOLVED: readonly RegExp[] = [
  /Cannot find (?:module|package) '((?:@[\w.-]+\/)?[A-Za-z0-9_][\w.-]*)(?:\/[^']*)?'/,
  /No module named '([A-Za-z_][\w.]*)'/,
  /(?:NoClassDefFoundError|ClassNotFoundException):?\s+([A-Za-z_][\w$]*(?:[./][A-Za-z_][\w$]*){2,})/,
  /Could not load file or assembly '([A-Za-z_][\w.]*)/,
  /no required module provides package ([^\s;]+)/,
  /cannot load such file -- ([\w/.-]+)/,
];
// The resolver's own words for a name it could not look up; a refused connection is not here, since it may be the service under test.
const UNRESOLVED_HOST = /(?:UnknownHostException:\s*|getaddrinfo (?:ENOTFOUND|EAI_AGAIN)\s+|Could not resolve host:\s*|Temporary failure in name resolution[^\n]*?\b)([A-Za-z0-9.-]+\.[A-Za-z]{2,})/;
// Files that declare a project's dependencies, by name.
const MANIFESTS: ReadonlySet<string> = new Set(["package.json", "requirements.txt", "requirements-dev.txt", "requirements-test.txt", "pyproject.toml", "setup.cfg", "setup.py", "Pipfile", "build.gradle", "build.gradle.kts", "pom.xml", "go.mod", "Gemfile", "packages.config", "Directory.Packages.props"]);
// A repository has a handful of manifests; this many is a monorepo, and reading more would slow every failing test.
const MAX_MANIFESTS = 200;
// A manifest is small; anything larger is not one worth reading in full.
const MAX_MANIFEST_BYTES = 512 * 1024;
// Listing the copy's files is one git call.
const LIST_TIMEOUT_MS = 10_000;
// A Java package prefix this short (`org.apache`) names a vendor, not a dependency.
const MIN_PACKAGE_SEGMENTS = 3;

/** The dependency a runtime says it could not load in `output`, or null when it says no such thing. */
export function unresolvedDependency(output: string): string | null {
  for (const p of UNRESOLVED) {
    const m = p.exec(output);
    if (m) return m[1]!;
  }
  return null;
}

/** The host a resolver could not look up in `output`, or null. */
export function unreachableHost(output: string): string | null {
  return UNRESOLVED_HOST.exec(output)?.[1] ?? null;
}

/** The project's dependency manifests under `root`, as text: tracked files only, so installed packages are never read. */
function manifests(root: string): string[] {
  const listed = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", timeout: LIST_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) return [];
  const paths = listed.stdout.split("\0").filter((p) => p !== "" && (MANIFESTS.has(basename(p)) || p.endsWith(".csproj") || /(?:^|\/)requirements[\w.-]*\.txt$/.test(p))).slice(0, MAX_MANIFESTS);
  const texts: string[] = [];
  for (const p of paths) {
    try {
      const file = join(root, p);
      if (statSync(file).size <= MAX_MANIFEST_BYTES) texts.push(readFileSync(file, "utf8"));
    } catch {
      // A manifest the change deleted or cannot be read declares nothing.
    }
  }
  return texts;
}

/** The names a manifest would use for `dependency`: a Node package, a Python distribution, a Java package prefix, an assembly, a module path. */
function namesOf(dependency: string): string[] {
  if (dependency.startsWith("@")) return [dependency.split("/").slice(0, 2).join("/")];
  const parts = dependency.split(/[./]/).filter(Boolean);
  // A JVM class: its package prefixes of at least three segments (org.apache.logging.log4j), and its last package segment (log4j).
  if (parts.length > MIN_PACKAGE_SEGMENTS && /^[A-Z]/.test(parts.at(-1)!)) {
    const pkg = parts.slice(0, -1);
    return [...pkg.slice(MIN_PACKAGE_SEGMENTS - 1).map((_, i) => pkg.slice(0, MIN_PACKAGE_SEGMENTS + i).join(".")), pkg.at(-1)!];
  }
  // A Go module path or an assembly is named whole; a Python module or a Node package by its top level.
  return [...new Set([dependency, parts[0]!])];
}

/** Whether a manifest under `root` names `dependency`, so its absence is the install's and not the change's. */
export function declaresDependency(root: string, dependency: string): boolean {
  const names = namesOf(dependency);
  const normal = (s: string): string => s.toLowerCase().replace(/[-_.]+/g, "-");
  return manifests(root).some((text) => {
    const t = normal(text);
    // A name inside a longer one (pkg in github.com/pkg/errors, log4j in log4j-core's group) is not that dependency.
    return names.some((n) => new RegExp(`(?:^|[^a-z0-9/@-])${normal(n).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?:$|[^a-z0-9/@-])`, "m").test(t));
  });
}

/**
 * Why `output` is the environment's failure and not the change's, or null
 * when nothing says so. `root` is the copy of the change the test ran in. An
 * assertion that failed is always the change's.
 */
export function environmentFault(output: string, root: string): EnvironmentFault | null {
  if (testFailure(output, root)?.kind === "assertion") return null;
  const host = unreachableHost(output);
  if (host !== null) return { reason: "host_unreachable", host };
  const dependency = unresolvedDependency(output);
  return dependency !== null && declaresDependency(root, dependency) ? { reason: "dependency_missing", dependency } : null;
}
