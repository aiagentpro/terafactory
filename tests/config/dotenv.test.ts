import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseDotEnv, loadDotEnv, applyDotEnvToProcess } from "../../cli/src/config/dotenv.ts";

let tmpDir: string;

before(() => { tmpDir = mkdtempSync(join(tmpdir(), "tera-dotenv-")); });
after(() => { rmSync(tmpDir, { recursive: true, force: true }); });

function write(name: string, content: string): string {
  const p = join(tmpDir, name);
  writeFileSync(p, content, "utf8");
  return p;
}

describe("parseDotEnv", () => {
  it("returns empty object for missing file", () => {
    assert.deepEqual(parseDotEnv(join(tmpDir, "nonexistent.env")), {});
  });

  it("parses basic KEY=value pairs", () => {
    const f = write(".env.basic", "FOO=bar\nBAZ=qux\n");
    assert.deepEqual(parseDotEnv(f), { FOO: "bar", BAZ: "qux" });
  });

  it("strips double quotes", () => {
    const f = write(".env.dq", 'KEY="hello world"\n');
    assert.deepEqual(parseDotEnv(f), { KEY: "hello world" });
  });

  it("strips single quotes", () => {
    const f = write(".env.sq", "KEY='hello world'\n");
    assert.deepEqual(parseDotEnv(f), { KEY: "hello world" });
  });

  it("unescapes \\\" in double-quoted values", () => {
    const f = write(".env.esc", 'KEY="say \\"hi\\""\n');
    assert.deepEqual(parseDotEnv(f), { KEY: 'say "hi"' });
  });

  it("skips full-line comments", () => {
    const f = write(".env.comments", "# this is a comment\nKEY=value\n");
    assert.deepEqual(parseDotEnv(f), { KEY: "value" });
  });

  it("skips blank lines", () => {
    const f = write(".env.blank", "\n\nKEY=value\n\n");
    assert.deepEqual(parseDotEnv(f), { KEY: "value" });
  });

  it("strips export prefix", () => {
    const f = write(".env.export", "export KEY=value\nexport OTHER=\"quoted\"\n");
    assert.deepEqual(parseDotEnv(f), { KEY: "value", OTHER: "quoted" });
  });

  it("skips shell expressions with $(", () => {
    const f = write(".env.shell", "KEY=$(whoami)\nSAFE=value\n");
    assert.deepEqual(parseDotEnv(f), { SAFE: "value" });
  });

  it("skips shell expressions with backtick", () => {
    const f = write(".env.bt", "KEY=`whoami`\nSAFE=value\n");
    assert.deepEqual(parseDotEnv(f), { SAFE: "value" });
  });

  it("skips lines without = sign", () => {
    const f = write(".env.noeq", "NOTAVAR\nKEY=value\n");
    assert.deepEqual(parseDotEnv(f), { KEY: "value" });
  });

  it("skips keys with invalid characters", () => {
    const f = write(".env.badkey", "1INVALID=value\nVALID=ok\n");
    assert.deepEqual(parseDotEnv(f), { VALID: "ok" });
  });

  it("handles empty value", () => {
    const f = write(".env.empty", "EMPTY=\n");
    assert.deepEqual(parseDotEnv(f), { EMPTY: "" });
  });

  it("handles value with = in it", () => {
    const f = write(".env.eqval", "KEY=a=b=c\n");
    assert.deepEqual(parseDotEnv(f), { KEY: "a=b=c" });
  });
});

describe("loadDotEnv", () => {
  it("returns base .env when no targetEnv", () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-le-"));
    try {
      writeFileSync(join(dir, ".env"), "BASE=1\n", "utf8");
      assert.deepEqual(loadDotEnv(dir), { BASE: "1" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("merges env-specific file; specific wins on conflict", () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-le2-"));
    try {
      writeFileSync(join(dir, ".env"), "BASE=1\nSHARED=base\n", "utf8");
      writeFileSync(join(dir, ".env.staging"), "SHARED=staging\nSTAGING_ONLY=yes\n", "utf8");
      const result = loadDotEnv(dir, "staging");
      assert.equal(result["BASE"], "1");
      assert.equal(result["SHARED"], "staging");
      assert.equal(result["STAGING_ONLY"], "yes");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("silently ignores missing .env", () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-le3-"));
    try {
      assert.deepEqual(loadDotEnv(dir), {});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("applyDotEnvToProcess", () => {
  it("populates process.env for vars not already set", () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-apply-"));
    try {
      const uniqueKey = `TERA_TEST_${Date.now()}`;
      writeFileSync(join(dir, ".env"), `${uniqueKey}=dotenv_value\n`, "utf8");
      delete process.env[uniqueKey];
      applyDotEnvToProcess(dir);
      assert.equal(process.env[uniqueKey], "dotenv_value");
      delete process.env[uniqueKey];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not overwrite vars already in shell env", () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-apply2-"));
    try {
      const uniqueKey = `TERA_TEST_${Date.now()}_B`;
      writeFileSync(join(dir, ".env"), `${uniqueKey}=from_file\n`, "utf8");
      process.env[uniqueKey] = "from_shell";
      applyDotEnvToProcess(dir);
      assert.equal(process.env[uniqueKey], "from_shell");
      delete process.env[uniqueKey];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a unit's worktree (KT-354)", () => {
  it("reads its main checkout's connections, its own winning, and a plain checkout is its own", async () => {
    const { spawnSync } = await import("node:child_process");
    const { mainCheckoutOf } = await import("../../cli/src/config/dotenv.ts");
    const main = mkdtempSync(join(tmpdir(), "tera-dotenv-main-"));
    const tree = `${main}-wt`;
    try {
      const git = (...a: string[]) => spawnSync("git", a, { cwd: main, encoding: "utf8" });
      git("init", "-q", "-b", "main");
      git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
      git("worktree", "add", "-q", "-b", "tera/X-1", tree);
      writeFileSync(join(main, ".env"), "GITHUB_APP_INSTALLATION_ID=77\nSHARED=main\n");
      assert.equal(mainCheckoutOf(main), null, "a main checkout is no worktree");
      assert.equal(mainCheckoutOf(tree), spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: main, encoding: "utf8" }).stdout.trim());
      assert.equal(loadDotEnv(tree)["GITHUB_APP_INSTALLATION_ID"], "77", "the worktree's GitHub calls find the installation");
      writeFileSync(join(tree, ".env"), "SHARED=tree\n");
      assert.equal(loadDotEnv(tree)["SHARED"], "tree");
    } finally {
      rmSync(main, { recursive: true, force: true });
      rmSync(tree, { recursive: true, force: true });
    }
  });
});
