// A command that calls a package manager the sandbox image lacks installs it
// itself, because each command runs in a container of its own.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { failureSignature } from "../../cli/src/bootstrap/classify.ts";
import { ensureTools, ownCommand } from "../../cli/src/bootstrap/tools.ts";

describe("ensureTools makes a command self-sufficient (found by the corpus)", () => {
  it("guards a python package manager at the pinned version, and puts it on PATH", () => {
    const out = ensureTools("uv sync --all-extras\nuv run pytest");
    assert.match(out, /^command -v uv >\/dev\/null 2>&1 \|\| python3 -m pip install --quiet --user uv==\d/);
    assert.match(out, /export PATH="\$HOME\/\.local\/bin:\$PATH"\nuv sync --all-extras\nuv run pytest$/);
  });

  it("guards each manager a script uses, once, and only those", () => {
    const out = ensureTools("poetry install && poetry run pytest\npip install -e .");
    assert.equal((out.match(/command -v poetry/g) ?? []).length, 1);
    assert.doesNotMatch(out, /command -v uv/);
    assert.equal(ensureTools("pip install -r requirements.txt\npytest"), "pip install -r requirements.txt\npytest", "a script that needs none is returned as it is");
  });

  it("is idempotent", () => {
    const once = ensureTools("poetry run pytest");
    assert.equal(ensureTools(once), once);
  });

  it("sends pnpm and yarn through corepack, and leaves a call that already does", () => {
    assert.equal(ensureTools("pnpm install --frozen-lockfile\npnpm run test"), "corepack pnpm install --frozen-lockfile\ncorepack pnpm run test");
    assert.equal(ensureTools("CI=1 yarn install && yarn test"), "CI=1 corepack yarn install && corepack yarn test");
    assert.equal(ensureTools("corepack pnpm test"), "corepack pnpm test");
    assert.equal(ensureTools("npx pnpm test"), "npx pnpm test".replace("npx pnpm", "npx pnpm"));
  });

  it("installs bun from its npm package, into HOME, and puts it on PATH (a consumer project uses bun)", () => {
    const out = ensureTools("bun install --frozen-lockfile\nbunx vitest run");
    assert.match(out, /^command -v bun >\/dev\/null 2>&1 \|\| npm install --silent --no-audit --no-fund --global --prefix "\$HOME\/\.local" bun\nexport PATH=/);
    assert.equal(ensureTools(out), out, "idempotent");
    assert.equal(ensureTools("echo bundle"), "echo bundle");
  });

  it("does not take a word that merely contains a tool's name for the tool", () => {
    assert.equal(ensureTools("echo uvicorn app:app\nmake yarn-lock-check"), "echo uvicorn app:app\nmake yarn-lock-check");
  });
});

describe("a person is shown the project's own command, not the guard in front of it (found on the first hosted run)", () => {
  it("skips the tool guards and the PATH line ensureTools adds", () => {
    assert.equal(ownCommand(ensureTools("bun install --frozen-lockfile")), "bun install --frozen-lockfile");
    assert.equal(ownCommand(ensureTools("uv sync\nuv run pytest")), "uv sync");
    assert.equal(ownCommand("npm ci"), "npm ci");
  });
});

describe("a failure's signature names the reason, not the hint about where its log is", () => {
  it("skips npm's rerun-with-loglevel line", () => {
    const sig = failureSignature("npm error code ENOTFOUND\nnpm error network request to https://registry.npmjs.org/x failed, reason: getaddrinfo ENOTFOUND\nnpm error A complete log of this run can be found in: /tmp/x\nnpm error You can rerun the command with `--loglevel=verbose` to see the logs in your terminal");
    assert.match(sig!, /getaddrinfo ENOTFOUND|code ENOTFOUND/);
    assert.doesNotMatch(sig!, /loglevel/);
  });
});
