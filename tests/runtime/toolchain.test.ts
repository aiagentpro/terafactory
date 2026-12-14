// each project's sandbox carries its stack's toolchain, and git
// works in it. ACQA-101's agent made its change but could run nothing: the
// sandbox had no python, pip, Poetry or pytest, and git failed because a
// worktree's .git names a folder in the main checkout the sandbox lacked.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

import { prepareToolchainImage, PYTHON_ENV_PRELUDE, TOOL_VERSIONS, toolchainDockerfile, toolchainEmpty, toolchainImage, toolchainOf, unrunnableTools } from "../../cli/src/runtime/runner/toolchain.ts";
import { dockerRunner, dockerSessionSandbox, gitMountsOf } from "../../cli/src/runtime/runner/docker.ts";
import { STACK_TOOLCHAINS, type CopiedStack } from "../../cli/src/runtime/runner/stack-images.ts";
import { seedRecipe } from "../../cli/src/bootstrap/seed.ts";

const BASE = "terafactory-server@sha256:" + "a".repeat(64);

function tree(files: Readonly<Record<string, string>>): { readonly root: string; readonly cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-toolchain-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const ACMEWEB = {
  "pyproject.toml": "[tool.poetry]\nname = 'acme-web'\n[tool.poetry.dependencies]\npython = \"^3.12\"\n[tool.poetry.group.dev.dependencies]\npytest = '8'\n",
  "poetry.lock": "",
  "dashboard/package.json": JSON.stringify({ name: "dashboard", scripts: { lint: "next lint" } }),
  "dashboard/pnpm-lock.yaml": "",
  ".github/workflows/ci.yml": "jobs:\n  python-checks:\n    steps:\n      - uses: actions/setup-python@v5\n        with:\n          python-version: '3.12'\n",
};

describe("a stack proven in its own image (KT-724)", () => {
  const SHOWS: readonly (readonly [Record<string, string>, CopiedStack, string])[] = [
    [{ "Package.swift": "// swift-tools-version:5.10\n" }, "swift", "swift"],
    [{ "pubspec.yaml": "name: app\n" }, "dart", "dart"],
    [{ "pubspec.yaml": "name: app\ndependencies:\n  flutter:\n    sdk: flutter\n" }, "flutter", "flutter"],
    [{ "mix.exs": "defmodule App.MixProject do\nend\n" }, "elixir", "mix"],
    [{ "app.cabal": "cabal-version: 2.4\n" }, "haskell", "cabal"],
    [{ "deno.json": "{}" }, "deno", "deno"],
  ];

  it("gets the toolchain copied from the image setup proves it in, so its checks run where its tickets run", () => {
    for (const [files, stack, tool] of SHOWS) {
      const t = tree(files);
      try {
        const tc = toolchainOf(t.root);
        assert.deepEqual(tc.stacks, [stack]);
        assert.equal(toolchainEmpty(tc), false, `${stack} needs an image of its own`);
        assert.ok(tc.label.includes(STACK_TOOLCHAINS[stack].label));
        const file = toolchainDockerfile(BASE, tc);
        assert.ok(file.includes(`COPY --from=${STACK_TOOLCHAINS[stack].from ?? STACK_TOOLCHAINS[stack].image} `), `${stack} copied from its pinned image`);
        assert.ok(file.trimEnd().endsWith("USER node"), "back to the sandbox's user");
        assert.deepEqual(unrunnableTools([tool], tc), [], `${tool} is runnable`);
        assert.deepEqual(unrunnableTools([tool], { ...tc, stacks: [] }), [tool], `${tool} is not, where the stack is not shown`);
      } finally {
        t.cleanup();
      }
    }
  });

  it("is proven by setup in the very image its toolchain is copied from, pinned to a version", () => {
    for (const [, stack] of SHOWS) {
      assert.match(STACK_TOOLCHAINS[stack].image, /:\d+\.\d+(\.\d+)?(-bookworm)?$/, `${stack} pinned`);
    }
  });
});

describe("the toolchain a repository shows (KT-381)", () => {
  it("is Python at the CI's version with Poetry, and pnpm, for an AcmeWeb-shaped repository", () => {
    const t = tree(ACMEWEB);
    try {
      const tc = toolchainOf(t.root);
      assert.deepEqual([tc.packages, tc.python, tc.pythonTools, tc.nodeTools], [["python3-pip", "python3-venv"], "3.12", ["poetry"], ["pnpm"]]);
      assert.equal(tc.label, "Python 3.12 + Poetry, pnpm");
      const file = toolchainDockerfile(BASE, tc);
      assert.match(file, new RegExp(`^FROM ${BASE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\nUSER root\n`));
      assert.match(file, /apt-get install -y --no-install-recommends python3-pip python3-venv/);
      assert.match(file, new RegExp(`uv==${TOOL_VERSIONS.uv} poetry==${TOOL_VERSIONS.poetry}`), "pinned, so the same repository gives the same image");
      assert.match(file, /uv python install 3\.12 .*ln -sf .*\/usr\/local\/bin\/python3\.12.*\/usr\/local\/bin\/python3 .*\/usr\/local\/bin\/python /);
      assert.match(file, new RegExp(`corepack prepare pnpm@${TOOL_VERSIONS.pnpm} --activate`));
      assert.match(file, /\nUSER node\n$/, "back to the image's own user");
    } finally {
      t.cleanup();
    }
  });

  it("installs the Go release a go.mod names, the newest of several modules, from go.dev (the distribution's 1.19 cannot read a 1.26 go.mod)", () => {
    const mono = tree({
      "src/a/go.mod": "module a\n\ngo 1.26.0\n",
      "src/b/go.mod": "module b\n\ngo 1.25.2\n\ntoolchain go1.27.1\n",
      "src/c/go.mod": "module c\n\ngo 1.24\n",
    });
    try {
      const t = toolchainOf(mono.root);
      assert.equal(t.go, "1.27.1");
      assert.deepEqual(t.packages, []);
      const dockerfile = toolchainDockerfile(BASE, t);
      assert.match(dockerfile, /https:\/\/go\.dev\/dl\/go1\.27\.1\.linux-\$a\.tar\.gz/);
      assert.match(dockerfile, /sha256sum -c/);
      assert.match(dockerfile, /ENV PATH=\/usr\/local\/go\/bin:\$PATH/);
      assert.doesNotMatch(dockerfile, /golang-go/);
    } finally {
      mono.cleanup();
    }
  });

  it("installs the Node, Java, .NET and Rust a repository pins from their publishers, never the distribution's or the session's", () => {
    const poly = tree({
      "web/package.json": JSON.stringify({ name: "web", engines: { node: ">=24.1" } }),
      "web/package-lock.json": "{}",
      "svc/pom.xml": "<project/>",
      "svc/Dockerfile": "FROM eclipse-temurin:25-jdk\n",
      "lib/Cargo.toml": "[package]\nname = 'lib'\n",
      "lib/rust-toolchain.toml": "[toolchain]\nchannel = \"1.98.0\"\n",
      "cart/cart.csproj": "<Project/>",
    });
    try {
      const t = toolchainOf(poly.root);
      assert.deepEqual([t.node, t.rust, t.dotnet], ["24.1", "1.98.0", "9.0"]);
      assert.equal(t.java, "21", "no version stated: the current long-term release, never the distribution's 17");
      assert.ok(!t.packages.includes("default-jdk-headless") && !t.packages.includes("cargo") && !t.packages.includes("rustc"));
      const d = toolchainDockerfile(BASE, t);
      assert.match(d, /nodejs\.org\/dist\/\$v\/node-\$v-linux-\$n\.tar\.gz/);
      assert.match(d, /ENV PATH=\/opt\/node\/bin:\$PATH/);
      assert.match(d, /api\.adoptium\.net\/v3\/binary\/latest\/21\//);
      assert.match(d, /dotnet-install\.sh --channel 9\.0/);
      assert.match(d, /--default-toolchain 1\.98\.0/);
    } finally {
      poly.cleanup();
    }
  });

  it("leaves the session's Node alone when a repository pins the same major", () => {
    const same = tree({ "package.json": JSON.stringify({ engines: { node: "22.x" } }), "package-lock.json": "{}", ".nvmrc": "22.12.0\n" });
    try {
      assert.equal(toolchainOf(same.root).node, "22.12.0");
      assert.equal(toolchainEmpty(toolchainOf(same.root)), true);
    } finally {
      same.cleanup();
    }
  });

  // QA (acme-site billing-service): setup proved the project on ruby:3.3, but the ticket's sandbox had Debian's Ruby 3.1.2 and no C compiler, so Bundler refused its Gemfile and the hidden tests never ran.
  it("gives a Ruby project the Ruby setup proved it on, from that same image, with what native gems build with", () => {
    const pinned = tree({ "Gemfile": "source \"https://rubygems.org\"\nruby \"~> 3.3\"\n", "Gemfile.lock": "", ".ruby-version": "3.3\n" });
    const bare = tree({ "Gemfile": "source \"https://rubygems.org\"\n", "Gemfile.lock": "" });
    try {
      const tc = toolchainOf(pinned.root);
      assert.equal(tc.ruby, "3.3");
      assert.equal(seedRecipe(pinned.root).workspaces.find((w) => w.stack === "ruby")!.image, "ruby:3.3-bookworm", "where setup proves it");
      const d = toolchainDockerfile(BASE, tc);
      assert.match(d, /COPY --from=ruby:3\.3-bookworm \/usr\/local\/bin\/ \/usr\/local\/bin\//, "copied from the very image setup proves it in");
      assert.match(d, /build-essential .*libyaml-dev/, "a C toolchain and headers for native gems");
      assert.match(d, /ENV GEM_HOME=\/usr\/local\/bundle /);
      assert.doesNotMatch(d, /ruby-full|ruby-bundler/, "never Debian's 3.1");
      assert.ok(tc.label.includes("Ruby 3.3"));
      assert.deepEqual(unrunnableTools(["ruby", "bundle", "gem"], tc), []);
      assert.equal(toolchainOf(bare.root).ruby, "3", "no version stated: the latest Ruby 3, as setup's image is");
      assert.equal(seedRecipe(bare.root).workspaces.find((w) => w.stack === "ruby")!.image, "ruby:3-bookworm");
    } finally {
      pinned.cleanup();
      bare.cleanup();
    }
  });

  it("takes pyproject's version when the CI names none, and adds nothing a repository does not show", () => {
    const py = tree({ "pyproject.toml": "[project]\nrequires-python = \">=3.11\"\n", "uv.lock": "" });
    const npm = tree({ "package.json": JSON.stringify({ scripts: { test: "node --test" } }), "package-lock.json": "{}" });
    const go = tree({ "go.mod": "module x\n" });
    try {
      assert.deepEqual([toolchainOf(py.root).python, toolchainOf(py.root).pythonTools], ["3.11", ["uv"]]);
      assert.equal(toolchainOf(npm.root).packages.length + toolchainOf(npm.root).nodeTools.length, 0, "the session image has Node and npm");
      assert.deepEqual([toolchainOf(go.root).packages, toolchainOf(go.root).go], [[], "1.24.5"], "Go comes from go.dev, never the distribution's years-old package");
    } finally {
      py.cleanup();
      npm.cleanup();
      go.cleanup();
    }
  });
});

describe("the toolchain image (KT-381)", () => {
  /** A docker that records its calls: an image is "known" once built. */
  function fakeDocker(): { readonly bin: string; readonly log: () => string[]; readonly cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), "tera-fake-docker-"));
    const bin = join(dir, "docker");
    writeFileSync(bin, `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$1 $2" in
  "image inspect") [ -f "${dir}/built" ] && { echo "sha256:${"b".repeat(64)}"; exit 0; }; exit 1 ;;
  "build --label") cat > "${dir}/Dockerfile"; touch "${dir}/built"; exit 0 ;;
esac
exit 0
`);
    chmodSync(bin, 0o755);
    return { bin, log: () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it("is built once by its recipe's digest and then reused, by its content-addressed id", () => {
    const t = tree(ACMEWEB);
    const d = fakeDocker();
    try {
      const first = toolchainImage(BASE, t.root, d.bin);
      assert.equal(first.image, `sha256:${"b".repeat(64)}`);
      assert.equal(d.log().filter((c) => c.startsWith("build")).length, 1);
      assert.match(d.log().find((c) => c.startsWith("build"))!, /-t tera-toolchain:[0-9a-f]{24} -$/);
      toolchainImage(BASE, t.root, d.bin);
      assert.equal(d.log().filter((c) => c.startsWith("build")).length, 1, "reused, not rebuilt");
    } finally {
      t.cleanup();
      d.cleanup();
    }
  });

  it("gives each command of a Python project's sandbox its checkout's Python environment first, and a Node project's none (KT-724)", async () => {
    const python = tree({ "pyproject.toml": "[project]\nname = 'prospects'\nrequires-python = '>=3.10'\n[project.optional-dependencies]\ndev = ['pytest']\n" });
    const node = tree({ "package.json": JSON.stringify({ name: "web", scripts: { test: "node --test" } }), "package-lock.json": "{}" });
    const d = fakeDocker();
    try {
      const env = { ...process.env, TERA_SERVER_SANDBOX: JSON.stringify({ image: BASE }) };
      const commandOf = async (root: string): Promise<string> => {
        const runner = dockerRunner(root, { docker: { image: BASE, env: [], egress: [] } } as never, d.bin, env);
        const ws = { kind: "docker" as const, id: "tera-u-1", path: root, branch: "", base: "", resumed: false };
        await runner.exec!(ws, "pytest", root, 10_000, env);
        // The log keeps a call per line, and the command is several: the last run's, read whole.
        const calls = d.log().join("\n");
        const run = calls.slice(calls.lastIndexOf("\nrun ") + 1);
        return run.slice(run.indexOf(" sh -c ") + " sh -c ".length);
      };
      const ran = await commandOf(python.root);
      assert.ok(ran.startsWith(PYTHON_ENV_PRELUDE), "the environment comes before the command");
      assert.ok(ran.endsWith("pytest"));
      assert.match(PYTHON_ENV_PRELUDE, /v=\/tera-cache\/venv/, "in the checkout's own cache overlay, which lasts the check pass");
      assert.match(PYTHON_ENV_PRELUDE, /uv venv -q --seed/, "made by uv: the system Python refuses pip (PEP 668) and its venv module is missing");
      assert.match(PYTHON_ENV_PRELUDE, /export VIRTUAL_ENV="\$v" PATH="\$v\/bin:\$PATH"/);
      assert.equal(await commandOf(node.root), "pytest");
    } finally {
      python.cleanup();
      node.cleanup();
      d.cleanup();
    }
  });

  it("is never built for a read-only session, which runs no command: a conversation's turn or a draft starts on the session image at once (ADR-111)", () => {
    const t = tree(ACMEWEB);
    const d = fakeDocker();
    try {
      dockerSessionSandbox(t.root, { docker: { image: BASE, egress: [] } } as never, d.bin, { ...process.env, TERA_SERVER_SANDBOX: JSON.stringify({ image: BASE }) });
      assert.equal(d.log().filter((c) => c.startsWith("build") || c.startsWith("image inspect")).length, 0, "no toolchain looked up or built");
      toolchainImage(BASE, t.root, d.bin);
      assert.equal(d.log().filter((c) => c.startsWith("build")).length, 1, "a ticket's sandbox still gets it");
    } finally {
      t.cleanup();
      d.cleanup();
    }
  });

  it("is not rebuilt for every ticket once its build failed: the failure is given back at once until the retry window passes (ADR-095)", () => {
    const t = tree(ACMEWEB);
    const dir = mkdtempSync(join(tmpdir(), "tera-fake-docker-"));
    const bin = join(dir, "docker");
    writeFileSync(bin, `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$1 $2" in
  "image inspect") exit 1 ;;
  "build --label") echo "go.dev: 503 Service Unavailable" >&2; exit 1 ;;
esac
exit 0
`);
    chmodSync(bin, 0o755);
    try {
      assert.throws(() => toolchainImage(BASE, t.root, bin), /could not be built: go\.dev: 503 Service Unavailable/);
      assert.throws(() => toolchainImage(BASE, t.root, bin), /could not be built: go\.dev: 503/);
      assert.equal(readFileSync(join(dir, "calls"), "utf8").split("\n").filter((c) => c.startsWith("build")).length, 1, "built once, not per ticket");
    } finally {
      t.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is built before a ticket without blocking the worker, so its job's heartbeat goes on (ACQA-81)", async () => {
    const t = tree(ACMEWEB);
    const dir = mkdtempSync(join(tmpdir(), "tera-slow-docker-"));
    const bin = join(dir, "docker");
    writeFileSync(bin, `#!/bin/sh\ncase "$1 $2" in\n  "image inspect") [ -f "${dir}/built" ] && { echo "sha256:${"c".repeat(64)}"; exit 0; }; exit 1 ;;\n  "build --label") cat > /dev/null; sleep 1; touch "${dir}/built"; exit 0 ;;\nesac\n`);
    chmodSync(bin, 0o755);
    try {
      let beats = 0;
      const heartbeat = setInterval(() => beats++, 50);
      await prepareToolchainImage(BASE, t.root, bin);
      clearInterval(heartbeat);
      assert.ok(beats >= 10, `the process kept running while it built (${beats} beats)`);
      assert.equal(toolchainImage(BASE, t.root, bin).image, `sha256:${"c".repeat(64)}`, "the runner then finds it built");
    } finally {
      t.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is the sandbox's own image when the repository needs nothing more", () => {
    const t = tree({ "package.json": "{}", "package-lock.json": "{}" });
    try {
      assert.equal(toolchainImage(BASE, t.root, "/nonexistent/docker").image, BASE, "no docker call at all");
    } finally {
      t.cleanup();
    }
  });
});

describe("git in a unit's sandbox (KT-381)", () => {
  it("mounts the repository's git directory read-only and the worktree's own folder read-write", () => {
    const main = mkdtempSync(join(tmpdir(), "tera-git-main-"));
    const wt = `${main}-wt`;
    try {
      const git = (...a: string[]) => spawnSync("git", a, { cwd: main, encoding: "utf8" });
      git("init", "-q", "-b", "main");
      git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
      git("worktree", "add", "-q", "-b", "tera/X-1", wt);
      const mounts = gitMountsOf(wt, {});
      const common = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: wt, encoding: "utf8" }).stdout.trim();
      assert.deepEqual(mounts, ["-v", `${common}:${common}:ro`, "-v", `${common}/worktrees/${wt.split("/").at(-1)}:${common}/worktrees/${wt.split("/").at(-1)}`]);
      assert.deepEqual(gitMountsOf(main, {}), [], "a main checkout carries its own .git");
    } finally {
      rmSync(main, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });
});

describe("which checks a project's sandbox can never run (ADR-095)", () => {
  it("names a CI machine's tool and a runtime the repository shows no sign of, and nothing its toolchain installs", () => {
    const go = tree({ "go.mod": "module x\n\ngo 1.26.0\n" });
    try {
      const t = toolchainOf(go.root);
      assert.deepEqual(unrunnableTools(["go", "helm", "kustomize", "dotnet", "npm", "pytest"], t), ["helm", "kustomize", "dotnet"], "go is installed; npm and pytest are the project's own to install");
    } finally {
      go.cleanup();
    }
  });
});
