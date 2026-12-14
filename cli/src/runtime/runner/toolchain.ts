// Each project's sandbox carries its stack's toolchain (ADR-081,
// design.md §11.13). terafactory's session image has the agents, Node,
// git and the system Python; a ticket in a Poetry project could run
// nothing there (ACQA-101: "poetry: not found"). The toolchain a repository
// shows (its manifests, lockfiles and CI setup steps) is installed once into
// an image derived from the session image, named by the recipe's digest and
// reused by every ticket until the recipe changes. Nothing is installed for
// a stack the repository does not show.

import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { recipeFromConfigText } from "../../bootstrap/recipe.ts";
import { toolVersionsIn } from "../../bootstrap/version-files.ts";
import { configPathFor } from "../../config/managed-settings.ts";
import { mapRepository } from "../../services/repo-survey.ts";
import { needsContainers } from "./engine.ts";
import { copiedStacksIn, stackDockerfileLines, STACK_TOOLCHAINS, type CopiedStack } from "./stack-images.ts";

// The tools' versions are pinned so the same repository gives the same image (CLAUDE.md M.3).
export const TOOL_VERSIONS = { uv: "0.8.22", poetry: "2.2.1", pipenv: "2025.0.4", pnpm: "10.17.1", yarn: "4.10.3", docker: "27.5.1", compose: "2.33.0", playwright: "1.55.0" } as const;
// The Docker CLI and the Compose plugin a project's tests drive the ticket's engine with, by published checksum per architecture.
const DOCKER_SHA256: Readonly<Record<string, { readonly arch: string; readonly cli: string; readonly compose: string }>> = {
  amd64: { arch: "x86_64", cli: "4f798b3ee1e0140eab5bf30b0edc4e84f4cdb53255a429dc3bbae9524845d640", compose: "6395dbb256db6ea28d5c6695bc9bc33866c07ad1c93792f8d85857f1c21c34ee" },
  arm64: { arch: "aarch64", cli: "e6b53725a73763ab3f988c73f8772eaed429754c1a579db5ff11f21990fd1817", compose: "03a42a0fc0614ffc3c9ebca521cab75e02c427b68e45e3f6867d9510b9a28818" },
};
// A first build downloads a Python and the package managers; later tickets reuse the image.
const BUILD_TIMEOUT_MS = 15 * 60_000;
const INSPECT_TIMEOUT_MS = 30_000;
const IMAGE_NAME = "tera-toolchain";
// A Python version as CI and manifests write it: 3, 3.12, 3.12.4.
const PY_VERSION = /^3(\.\d+){0,2}$/;
// A Go version as go.mod and a recipe write it: 1.27, 1.27.1.
const GO_VERSION = /^1\.\d+(\.\d+)?$/;
// The Go installed when a repository shows Go but no version: new enough to fetch the toolchain a go.mod names (Go 1.21+).
const DEFAULT_GO = "1.24.5";
// What is installed when a repository shows the stack but no version it pins: the current long-term releases.
const DEFAULT_JAVA = "21";
const DEFAULT_RUST = "stable";
const DEFAULT_DOTNET = "9.0";
const DEFAULT_RUBY = "3";
// A Node, Java, .NET or Rust version as a manifest or recipe writes it: 24, 24.1, 24.1.0, 1.98, 1.98.0.
const NUMERIC_VERSION = /^\d+(\.\d+){0,2}$/;

export interface Toolchain {
  /** Debian packages beyond the session image's. */
  readonly packages: readonly string[];
  /** The Python version to install beside the system one, when the repository asks for one. */
  readonly python: string | null;
  /** The Go release to install from go.dev (never the distribution's, which is years behind a go.mod), when the repository shows Go. */
  readonly go: string | null;
  /** Releases of the other runtimes a repository pins, installed from their own publishers rather than the distribution's years-old packages; null: nothing pinned, the distribution's (or the session image's) stays. */
  readonly node: string | null;
  readonly java: string | null;
  readonly dotnet: string | null;
  readonly rust: string | null;
  /** The Ruby setup proves the project on, copied from that same `ruby:<version>-bookworm` image (Debian's own is 3.1). */
  readonly ruby?: string | null;
  /** Python package managers, installed with pip at pinned versions. */
  readonly pythonTools: readonly ("poetry" | "uv" | "pipenv")[];
  /** Node package managers, through corepack at pinned versions. */
  readonly nodeTools: readonly ("pnpm" | "yarn")[];
  /** The Docker CLI and Compose, for tests that start containers on the ticket's engine. */
  readonly containers?: boolean;
  /** A browser's system libraries, for Playwright tests; the browser itself is downloaded into the project's cache. */
  readonly browsers?: boolean;
  /** Stacks whose toolchain is copied from the image setup proves them in. */
  readonly stacks?: readonly CopiedStack[];
  /** In words, for setup and Settings ("Python 3.12 + Poetry, pnpm"). */
  readonly label: string;
}

const uniq = <T>(xs: readonly T[]): T[] => [...new Set(xs)];

/** The Python version the repository's CI sets up, else the one its pyproject requires; null when neither says. */
function pythonVersionOf(repoRoot: string): string | null {
  const dir = join(repoRoot, ".github", "workflows");
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).filter((x) => /\.ya?ml$/.test(x)).sort()) {
      const v = /python-version:\s*['"]?([0-9.]+)['"]?/.exec(readFileSync(join(dir, f), "utf8"))?.[1];
      if (v && PY_VERSION.test(v)) return v;
    }
  }
  const pyproject = join(repoRoot, "pyproject.toml");
  if (existsSync(pyproject)) {
    const text = readFileSync(pyproject, "utf8");
    const v = /^python\s*=\s*["'][\^~>=]*\s*(3\.\d+)/m.exec(text)?.[1] ?? /requires-python\s*=\s*["']\s*[>=~^]*\s*(3\.\d+)/.exec(text)?.[1];
    if (v) return v;
  }
  return null;
}

const goSort = (a: string, b: string): number => {
  const parts = (v: string): number[] => v.split(".").map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

/** The highest Go a go.mod of the repository (root, or up to two folders down) names: its toolchain line, else its go line; null when none does. */
export function goVersionOf(repoRoot: string): string | null {
  const found: string[] = [];
  const scan = (dir: string, depth: number): void => {
    const mod = join(dir, "go.mod");
    if (existsSync(mod)) {
      const text = readFileSync(mod, "utf8");
      for (const m of [/^toolchain\s+go(\d+\.\d+(?:\.\d+)?)\s*$/m, /^go\s+(\d+\.\d+(?:\.\d+)?)\s*$/m]) {
        const v = m.exec(text)?.[1];
        if (v && GO_VERSION.test(v)) { found.push(v); break; }
      }
    }
    if (depth === 0) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "vendor") scan(join(dir, e.name), depth - 1);
    }
  };
  try {
    scan(repoRoot, 2);
  } catch {
    // An unreadable tree names no version.
  }
  return found.sort(goSort).at(-1) ?? null;
}

/** A version the repository states for its Node: `.nvmrc`, `.node-version` or package.json `engines.node` at the root or one folder down; null when none is a plain version. */
export function nodeVersionOf(repoRoot: string): string | null {
  const read = (path: string): string | null => (existsSync(path) ? readFileSync(path, "utf8") : null);
  const plain = (text: string | null): string | null => {
    const v = /^\s*v?(\d+(?:\.\d+){0,2})\s*$/m.exec(text ?? "")?.[1];
    return v && NUMERIC_VERSION.test(v) ? v : null;
  };
  const dirs = [repoRoot];
  try {
    for (const e of readdirSync(repoRoot, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") dirs.push(join(repoRoot, e.name));
  } catch {
    // An unreadable tree names no version.
  }
  for (const d of dirs) {
    const v = plain(read(join(d, ".nvmrc"))) ?? plain(read(join(d, ".node-version")));
    if (v) return v;
    const engines = /"node"\s*:\s*"[\^~>=\s]*v?(\d+(?:\.\d+){0,2})/.exec(read(join(d, "package.json")) ?? "")?.[1];
    if (engines && NUMERIC_VERSION.test(engines)) return engines;
  }
  return null;
}

/** The channel a `rust-toolchain(.toml)` at the root or one folder down pins: a version or stable, beta, nightly; null when none does. */
export function rustChannelOf(repoRoot: string): string | null {
  const dirs = [repoRoot];
  try {
    for (const e of readdirSync(repoRoot, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "target") dirs.push(join(repoRoot, e.name));
  } catch {
    // An unreadable tree names no channel.
  }
  for (const d of dirs) for (const f of ["rust-toolchain.toml", "rust-toolchain"]) {
    const p = join(d, f);
    if (!existsSync(p)) continue;
    const text = readFileSync(p, "utf8");
    const c = /channel\s*=\s*["']([^"']+)["']/.exec(text)?.[1] ?? /^\s*([0-9][0-9.]*|stable|beta|nightly[-\w]*)\s*$/m.exec(text)?.[1];
    if (c && /^(\d+(\.\d+){1,2}|stable|beta|nightly[-\w]*)$/.test(c)) return c;
  }
  return null;
}

/** The recipe a bootstrap proved for this project (BOOT.3), from its config; null when it has none or it is not valid. */
function recipeOf(repoRoot: string): ReturnType<typeof recipeFromConfigText> {
  try {
    const path = configPathFor(repoRoot);
    return existsSync(path) ? recipeFromConfigText(readFileSync(path, "utf8")) : null;
  } catch {
    return null;
  }
}

// A package.json that declares Playwright: its tests need a browser.
const PLAYWRIGHT = /"(@playwright\/test|playwright)"\s*:/;

/** Whether a package.json at the root or one folder below declares Playwright. */
export function usesPlaywright(repoRoot: string): boolean {
  const at = (dir: string): boolean => existsSync(join(dir, "package.json")) && PLAYWRIGHT.test(readFileSync(join(dir, "package.json"), "utf8"));
  if (at(repoRoot)) return true;
  try {
    return readdirSync(repoRoot, { withFileTypes: true }).some((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules" && at(join(repoRoot, e.name)));
  } catch {
    return false;
  }
}

// Programs a repository's checks name that its stack's toolchain installs, and programs of the CI's own machines that no sandbox carries.
const RUNTIME_TOOLS = ["swift", "dart", "flutter", "mix", "elixir", "ghc", "cabal", "stack", "deno", "go", "gofmt", "cargo", "rustc", "rustup", "java", "javac", "mvn", "gradle", "dotnet", "ruby", "bundle", "gem", "php", "composer", "poetry", "pipenv", "pnpm", "yarn"] as const;
const CI_ONLY_TOOLS = ["helm", "kustomize", "terraform", "tofu", "kubectl", "skaffold", "gcloud", "aws", "az", "pulumi", "ansible", "packer", "tflint", "hadolint", "actionlint", "kubeval"] as const;

/** The programs `t`'s image carries, of those a check commonly names (RUNTIME_TOOLS). */
function providedRuntimeTools(t: Toolchain): ReadonlySet<string> {
  const have = new Set<string>();
  if (t.go !== null) ["go", "gofmt"].forEach((x) => have.add(x));
  if (t.java !== null) ["java", "javac"].forEach((x) => have.add(x));
  if (t.packages.includes("maven")) have.add("mvn");
  if (t.dotnet !== null) have.add("dotnet");
  if (t.rust !== null) ["cargo", "rustc", "rustup"].forEach((x) => have.add(x));
  if (t.ruby) ["ruby", "gem", "bundle"].forEach((x) => have.add(x));
  if (t.packages.includes("php-cli")) have.add("php");
  if (t.packages.includes("composer")) have.add("composer");
  for (const x of t.nodeTools) have.add(x);
  for (const x of t.pythonTools) have.add(x);
  for (const s of t.stacks ?? []) for (const x of STACK_TOOLCHAINS[s].tools) have.add(x);
  return have;
}

/** Of `tools` (a check's programs, from toolsOf), those its sandbox for `t` will never have: a stack's runtime its repository shows no sign of, or a CI machine's own tool. */
export function unrunnableTools(tools: readonly string[], t: Toolchain): string[] {
  const have = providedRuntimeTools(t);
  return tools.filter((x) => ((CI_ONLY_TOOLS as readonly string[]).includes(x) || (RUNTIME_TOOLS as readonly string[]).includes(x)) && !have.has(x));
}

/** The toolchain the repository shows, with what its proven recipe adds; empty when the session image already has all it needs. */
export function toolchainOf(repoRoot: string): Toolchain {
  const stacks = mapRepository(repoRoot).stacks;
  const recipe = recipeOf(repoRoot);
  const packages: string[] = [];
  const pythonTools: Toolchain["pythonTools"][number][] = [];
  const nodeTools: Toolchain["nodeTools"][number][] = [];
  const words: string[] = [];
  let python: string | null = null;
  let go: string | null = null;
  let nodeRelease: string | null = null;
  let java: string | null = null;
  let dotnet: string | null = null;
  let rust: string | null = null;
  let ruby: string | null = null;
  const stated = (name: string): string | null => {
    const v = recipe && recipe.ok ? recipe.recipe.toolchains.find((t) => t.name === name)?.version : undefined;
    return v && NUMERIC_VERSION.test(v) ? v : null;
  };
  for (const s of stacks) {
    if (s.language === "python") {
      packages.push("python3-pip", "python3-venv");
      python ??= pythonVersionOf(repoRoot);
      if (s.manager === "poetry" || s.manager === "uv" || s.manager === "pipenv") pythonTools.push(s.manager);
    } else if (s.language === "javascript" || s.language === "typescript") {
      nodeRelease ??= nodeVersionOf(repoRoot) ?? stated("node");
      if (s.manager?.startsWith("pnpm")) nodeTools.push("pnpm");
      if (s.manager?.startsWith("yarn")) nodeTools.push("yarn");
    } else if (s.language === "go") go = goVersionOf(repoRoot) ?? DEFAULT_GO;
    else if (s.language === "rust") packages.push("build-essential");
    else if (s.language === "java" || s.language === "kotlin") packages.push(...(s.manager?.startsWith("maven") ? ["maven"] : []));
    else if (s.language === "dotnet") dotnet ??= stated("dotnet") ?? DEFAULT_DOTNET;
    // As setup's proof picks its image (bootstrap/seed.ts): the recipe's version, else the repository's own version files.
    else if (s.language === "ruby") ruby ??= stated("ruby") ?? rubyVersionOf(repoRoot) ?? DEFAULT_RUBY;
    else if (s.language === "php") packages.push("php-cli", "composer");
  }
  if (stacks.some((s) => s.language === "java" || s.language === "kotlin")) java = stated("java") ?? DEFAULT_JAVA;
  if (stacks.some((s) => s.language === "rust")) rust = stated("rust") ?? rustChannelOf(repoRoot) ?? DEFAULT_RUST;
  // What a bootstrap proved the project needs, beyond what its manifests imply: system packages, and the Python the repository states.
  if (recipe && recipe.ok) {
    packages.push(...recipe.recipe.system_packages);
    const stated = recipe.recipe.toolchains.find((t) => t.name === "python")?.version;
    if (python === null && stated && PY_VERSION.test(stated) && packages.some((p) => p.startsWith("python3"))) python = stated;
    const goStated = recipe.recipe.toolchains.find((t) => t.name === "go")?.version;
    if (go !== null && goStated && GO_VERSION.test(goStated) && goSort(goStated, go) > 0) go = goStated;
  }
  const tools = uniq(pythonTools);
  const node = uniq(nodeTools);
  const pkgs = uniq(packages).sort();
  if (pkgs.some((p) => p.startsWith("python3"))) words.push(`Python ${python ?? "3 (the system's)"}${tools.length > 0 ? ` + ${tools.map((t) => t[0]!.toUpperCase() + t.slice(1)).join(", ")}` : ""}`);
  if (node.length > 0) words.push(node.join(", "));
  if (go !== null) words.push(`Go ${go}`);
  if (nodeRelease !== null && !nodeRelease.startsWith("22")) words.push(`Node ${nodeRelease}`);
  if (java !== null) words.push(`Java ${java}`);
  if (dotnet !== null) words.push(`.NET ${dotnet}`);
  if (rust !== null) words.push(`Rust ${rust}`);
  if (ruby !== null) words.push(`Ruby ${ruby}`);
  if (pkgs.includes("php-cli")) words.push("PHP");
  const fromRecipe = recipe && recipe.ok ? recipe.recipe.system_packages.filter((p) => !p.startsWith("python3")) : [];
  if (fromRecipe.length > 0) words.push(`${fromRecipe.length} system package${fromRecipe.length === 1 ? "" : "s"} from the recipe`);
  const copied = copiedStacksOf(repoRoot, recipe && recipe.ok ? recipe.recipe.workspaces.map((w) => w.dir) : []);
  for (const st of copied) words.push(STACK_TOOLCHAINS[st].label);
  const containers = needsContainers(repoRoot);
  const browsers = usesPlaywright(repoRoot);
  if (containers) words.push("Docker CLI and Compose");
  if (browsers) words.push("a browser's libraries");
  return { packages: pkgs, python, go, node: nodeRelease, java, dotnet, rust, ...(ruby !== null ? { ruby } : {}), pythonTools: tools, nodeTools: node, ...(containers ? { containers } : {}), ...(browsers ? { browsers } : {}), ...(copied.length > 0 ? { stacks: copied } : {}), label: words.join(", ") };
}

/** The Ruby the root's `.ruby-version` or `.tool-versions` states; null when neither does. */
function rubyVersionOf(repoRoot: string): string | null {
  const v = toolVersionsIn(repoRoot, ".").find((t) => t.name === "ruby")?.version;
  return v && NUMERIC_VERSION.test(v) ? v : null;
}

/** The copied stacks the checkout's root and the recipe's workspaces show, each once. */
function copiedStacksOf(repoRoot: string, dirs: readonly string[]): CopiedStack[] {
  const found = new Set<CopiedStack>();
  for (const dir of new Set([".", ...dirs])) {
    const at = join(repoRoot, dir);
    let names: string[];
    try {
      names = readdirSync(at);
    } catch {
      // A workspace the recipe names that this revision has not got shows nothing.
      continue;
    }
    for (const st of copiedStacksIn(names, (f) => readFileSync(join(at, f), "utf8"))) found.add(st);
  }
  return [...found];
}

/** Whether `t` gives the sandbox a Python, and so each checkout a Python environment of its own. */
export const hasPython = (t: Toolchain): boolean => t.packages.includes("python3-pip");

/**
 * The lines run before each command of a Python sandbox: a virtual
 * environment in the checkout's own cache overlay, made with uv on first use
 * and first on PATH. The system pip refuses to install (PEP 668) and each
 * command is a container of its own, so an install reaches the tests after
 * it only there; the overlay is the checkout's, never another ticket's.
 * Without a writable cache it lasts the one command.
 */
export const PYTHON_ENV_PRELUDE = [
  "v=/tera-cache/venv; { [ -d /tera-cache ] && [ -w /tera-cache ]; } || v=/tmp/tera-venv",
  '[ -x "$v/bin/python" ] || uv venv -q --seed --python "$(command -v python3)" "$v" >/dev/null 2>&1 || uv venv -q --python "$(command -v python3)" "$v" >/dev/null 2>&1',
  '[ -x "$v/bin/python" ] && export VIRTUAL_ENV="$v" PATH="$v/bin:$PATH"',
  "",
].join("\n");

/** Whether the session image is enough as it is. */
export const toolchainEmpty = (t: Toolchain): boolean => t.packages.length === 0 && t.go === null && t.java === null && t.dotnet === null && t.rust === null && !t.ruby && (t.node === null || t.node.startsWith("22")) && t.nodeTools.length === 0 && t.containers !== true && t.browsers !== true && (t.stacks ?? []).length === 0;

/** The Dockerfile that adds `t` to `base`: as root to install, then back to the image's own user. */
export function toolchainDockerfile(base: string, t: Toolchain): string {
  const lines = [`FROM ${base}`, "USER root"];
  if (t.packages.length > 0) lines.push(`RUN apt-get update && apt-get install -y --no-install-recommends ${t.packages.join(" ")} && rm -rf /var/lib/apt/lists/*`);
  if (t.packages.includes("python3-pip")) {
    // `python` as CI machines have it; a version the repository asks for, from uv's standalone builds, ahead of the system one on PATH.
    lines.push(`RUN pip install --break-system-packages --no-cache-dir uv==${TOOL_VERSIONS.uv}${t.pythonTools.filter((x) => x !== "uv").map((x) => ` ${x}==${TOOL_VERSIONS[x]}`).join("")}`);
    lines.push(t.python
      ? `RUN UV_PYTHON_INSTALL_DIR=/opt/python uv python install ${t.python} && ln -sf "$(UV_PYTHON_INSTALL_DIR=/opt/python uv python find ${t.python})" /usr/local/bin/python${t.python.split(".").slice(0, 2).join(".")} && ln -sf /usr/local/bin/python${t.python.split(".").slice(0, 2).join(".")} /usr/local/bin/python3 && ln -sf /usr/local/bin/python3 /usr/local/bin/python && chmod -R a+rX /opt/python`
      : "RUN ln -sf /usr/bin/python3 /usr/local/bin/python");
  }
  if (t.go !== null) {
    // The release itself, by its published checksum: a distribution's Go is years behind what a go.mod asks for. A go.mod's own newer toolchain line is fetched by this Go.
    const v = t.go.split(".").length === 2 ? `${t.go}.0` : t.go;
    lines.push(`RUN set -e; a=$(dpkg --print-architecture); case "$a" in amd64|arm64) ;; *) echo "no Go release for $a" >&2; exit 1;; esac; `
      + `curl -fsSL -o /tmp/go.tgz "https://go.dev/dl/go${v}.linux-$a.tar.gz" && curl -fsSL "https://dl.google.com/go/go${v}.linux-$a.tar.gz.sha256" | awk '{print $1"  /tmp/go.tgz"}' | sha256sum -c - && `
      + "tar -C /usr/local -xzf /tmp/go.tgz && rm /tmp/go.tgz", "ENV PATH=/usr/local/go/bin:$PATH");
  }
  // Each runtime a repository pins comes from its publisher, at that version: a distribution's package is years behind (Debian: Java 17, Rust 1.63, no .NET, and the session's Node 22).
  if (t.node !== null && !t.node.startsWith("22")) {
    const m = t.node.split(".")[0]!;
    lines.push(`RUN set -e; apt-get update && apt-get install -y --no-install-recommends xz-utils && rm -rf /var/lib/apt/lists/*; v=$(curl -fsSL https://nodejs.org/dist/index.json | jq -r --arg m "v${t.node}" '[.[] | select(.version == $m or (.version | startswith($m + ".")))][0].version'); `
      + `case "$v" in v${m}.*) ;; *) echo "no Node ${t.node} release" >&2; exit 1;; esac; case "$(dpkg --print-architecture)" in amd64) n=x64;; arm64) n=arm64;; *) echo "no Node build for this architecture" >&2; exit 1;; esac; `
      + `curl -fsSL -o /tmp/node.tgz "https://nodejs.org/dist/$v/node-$v-linux-$n.tar.gz" && curl -fsSL "https://nodejs.org/dist/$v/SHASUMS256.txt" | grep " node-$v-linux-$n.tar.gz$" | awk '{print $1"  /tmp/node.tgz"}' | sha256sum -c - && `
      + "mkdir -p /opt/node && tar -xzf /tmp/node.tgz -C /opt/node --strip-components=1 && rm /tmp/node.tgz", "ENV PATH=/opt/node/bin:$PATH");
  }
  if (t.java !== null) {
    const major = t.java.split(".")[0]!;
    lines.push(`RUN set -e; case "$(dpkg --print-architecture)" in amd64) j=x64;; arm64) j=aarch64;; *) echo "no JDK build for this architecture" >&2; exit 1;; esac; `
      + `curl -fsSL -o /tmp/jdk.tgz "https://api.adoptium.net/v3/binary/latest/${major}/ga/linux/$j/jdk/hotspot/normal/eclipse" && mkdir -p /opt/java && tar -xzf /tmp/jdk.tgz -C /opt/java --strip-components=1 && rm /tmp/jdk.tgz`, "ENV JAVA_HOME=/opt/java PATH=/opt/java/bin:$PATH");
  }
  if (t.dotnet !== null) {
    const channel = t.dotnet.split(".").length === 1 ? `${t.dotnet}.0` : t.dotnet.split(".").slice(0, 2).join(".");
    lines.push("RUN set -e; apt-get update && apt-get install -y --no-install-recommends libicu72 libssl3 zlib1g && rm -rf /var/lib/apt/lists/*; "
      + `curl -fsSL -o /tmp/dotnet-install.sh https://dot.net/v1/dotnet-install.sh && bash /tmp/dotnet-install.sh --channel ${channel} --install-dir /usr/share/dotnet && ln -sf /usr/share/dotnet/dotnet /usr/local/bin/dotnet && rm /tmp/dotnet-install.sh`,
      "ENV DOTNET_ROOT=/usr/share/dotnet DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1");
  }
  if (t.rust !== null) {
    lines.push("ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:$PATH",
      `RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain ${t.rust} && chmod -R a+rwX /opt/rustup /opt/cargo`);
  }
  if (t.ruby) {
    // Ruby's own files from the image setup proves it in, never that image's Debian or other files; a C toolchain and headers so native gems build. Gems install where the sandbox's user may write.
    const from = `ruby:${t.ruby}-bookworm`;
    lines.push("RUN apt-get update && apt-get install -y --no-install-recommends build-essential libffi-dev libgmp-dev libssl-dev libyaml-dev pkg-config zlib1g-dev && rm -rf /var/lib/apt/lists/*",
      `COPY --from=${from} /usr/local/bin/ /usr/local/bin/`,
      `COPY --from=${from} /usr/local/lib/ruby /usr/local/lib/ruby`,
      `COPY --from=${from} /usr/local/lib/libruby.so* /usr/local/lib/`,
      `COPY --from=${from} /usr/local/lib/pkgconfig/ruby*.pc /usr/local/lib/pkgconfig/`,
      `COPY --from=${from} /usr/local/include/ /usr/local/include/`,
      "RUN ldconfig && mkdir -p /usr/local/bundle && chmod a+rwX /usr/local/bundle",
      "ENV GEM_HOME=/usr/local/bundle BUNDLE_APP_CONFIG=/usr/local/bundle BUNDLE_SILENCE_ROOT_WARNING=1 LANG=C.UTF-8 PATH=/usr/local/bundle/bin:$PATH");
  }
  // Prepared where every sandbox user reads them, not in the builder's home.
  if (t.nodeTools.length > 0) lines.push("ENV COREPACK_HOME=/opt/corepack", `RUN corepack enable && ${t.nodeTools.map((x) => `corepack prepare ${x}@${TOOL_VERSIONS[x]} --activate`).join(" && ")} && chmod -R a+rX /opt/corepack`);
  if (t.containers) {
    const cases = Object.entries(DOCKER_SHA256).map(([deb, s]) => `${deb}) a=${s.arch}; cli=${s.cli}; compose=${s.compose};;`).join(" ");
    lines.push(`RUN set -e; case "$(dpkg --print-architecture)" in ${cases} *) echo "no pinned Docker CLI for this architecture" >&2; exit 1;; esac; `
      + `curl -fsSL -o /tmp/docker.tgz "https://download.docker.com/linux/static/stable/$a/docker-${TOOL_VERSIONS.docker}.tgz" && echo "$cli  /tmp/docker.tgz" | sha256sum -c - && tar -xzf /tmp/docker.tgz -C /usr/local/bin --strip-components=1 docker/docker && rm /tmp/docker.tgz; `
      + `mkdir -p /usr/local/lib/docker/cli-plugins && curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-compose "https://github.com/docker/compose/releases/download/v${TOOL_VERSIONS.compose}/docker-compose-linux-$a" && echo "$compose  /usr/local/lib/docker/cli-plugins/docker-compose" | sha256sum -c - && chmod a+rx /usr/local/lib/docker/cli-plugins/docker-compose`);
  }
  // The libraries a headless Chromium needs, at Playwright's own list; the browser is downloaded into the project's cache.
  if (t.stacks && t.stacks.length > 0) lines.push(...stackDockerfileLines(t.stacks));
  if (t.browsers) lines.push(`RUN npx -y playwright@${TOOL_VERSIONS.playwright} install-deps chromium && rm -rf /var/lib/apt/lists/* /root/.npm`);
  lines.push("USER node");
  return `${lines.join("\n")}\n`;
}

const tagOf = (dockerfile: string): string => `${IMAGE_NAME}:${createHash("sha256").update(dockerfile).digest("hex").slice(0, 24)}`;

function imageId(tag: string, docker: string, env: NodeJS.ProcessEnv): string | null {
  const r = spawnSync(docker, ["image", "inspect", "--format", "{{.Id}}", tag], { encoding: "utf8", timeout: INSPECT_TIMEOUT_MS, env });
  const out = (r.stdout ?? "").trim();
  return r.status === 0 && /^sha256:[0-9a-f]{64}$/.test(out) ? out : null;
}

/**
 * Builds `repoRoot`'s toolchain image without blocking the process, so a
 * worker keeps its job's lease while a first build runs (a minute or more;
 * blocking it lost ACQA-81's lease). The runner then finds it built. A
 * build that fails is left for the runner to report when it places the
 * sandbox. Nothing to do when the image exists or none is needed.
 */
export async function prepareToolchainImage(base: string, repoRoot: string, docker = "docker", env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const t = toolchainOf(repoRoot);
  if (toolchainEmpty(t)) return;
  const dockerfile = toolchainDockerfile(base, t);
  const tag = tagOf(dockerfile);
  if (imageId(tag, docker, env)) return;
  await new Promise<void>((done) => {
    const p = spawn(docker, ["build", "--label", "tera.toolchain=1", "-t", tag, "-"], { env, stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => p.kill("SIGKILL"), BUILD_TIMEOUT_MS);
    p.on("error", () => { clearTimeout(timer); done(); });
    p.on("close", () => { clearTimeout(timer); done(); });
    p.stdin.end(dockerfile);
  });
}

/** The sandbox image `repoRoot` has now, never building one: `base` when it needs nothing more, its built image, or null before it is built. */
export function builtToolchainImage(base: string, repoRoot: string, docker = "docker", env: NodeJS.ProcessEnv = process.env): string | null {
  const t = toolchainOf(repoRoot);
  return toolchainEmpty(t) ? base : imageId(tagOf(toolchainDockerfile(base, t)), docker, env);
}

/**
 * The sandbox image for `repoRoot`: `base` itself when the repository needs
 * nothing more, else an image built once from `base` and the repository's
 * toolchain, by its recipe's digest, and returned by its image id (content
 * addressed, so pinned). Throws when the build fails, with Docker's words.
 */
export function toolchainImage(base: string, repoRoot: string, docker = "docker", env: NodeJS.ProcessEnv = process.env): { readonly image: string; readonly toolchain: Toolchain } {
  const t = toolchainOf(repoRoot);
  if (toolchainEmpty(t)) return { image: base, toolchain: t };
  const dockerfile = toolchainDockerfile(base, t);
  const tag = tagOf(dockerfile);
  const id = (): string | null => imageId(tag, docker, env);
  const known = id();
  if (known) return { image: known, toolchain: t };
  const failed = failedBuilds.get(tag);
  if (failed && Date.now() - failed.at < BUILD_RETRY_MS) throw new Error(failed.message);
  const built = spawnSync(docker, ["build", "--label", "tera.toolchain=1", "-t", tag, "-"], { input: dockerfile, encoding: "utf8", timeout: BUILD_TIMEOUT_MS, env, maxBuffer: 64 * 1024 * 1024 });
  const made = built.status === 0 ? id() : null;
  if (!made) {
    const message = `the sandbox's toolchain (${t.label}) could not be built: ${`${built.stderr ?? ""}${built.error?.message ?? ""}`.trim().split("\n").slice(-3).join(" ")}`;
    failedBuilds.set(tag, { at: Date.now(), message });
    throw new Error(message);
  }
  failedBuilds.delete(tag);
  return { image: made, toolchain: t };
}

// A recipe that failed to build is tried again after this long, not on every ticket (a release server down, a version withdrawn).
const BUILD_RETRY_MS = 30 * 60_000;
const failedBuilds = new Map<string, { readonly at: number; readonly message: string }>();
