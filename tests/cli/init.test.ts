// Tests for `terafactory init`. phase 13 of the archived docs/archive/build-plan.md.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { spawnSync } from "node:child_process";
import { detectDefaultBase, runInit } from "../../cli/src/cli/init.ts";
import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { effectivePromptTemplate, loadWorkflow } from "../../cli/src/loop/workflow.ts";
import { STANDARD_WORK } from "../../cli/src/loop/standard-work.ts";
import { claudeCodeAcpCommand } from "../../cli/src/harness/acp-client.ts";
import { agentCommand } from "../../cli/src/loop/orchestrator.ts";
import { resolve } from "node:path";

const TERAFACTORY_ROOT = resolve(import.meta.dirname, "..", "..");

describe("terafactory init", () => {
  let cwd: string;

  before(() => {
    cwd = mkdtempSync(join(tmpdir(), "tera-init-"));
  });

  after(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("creates expected files on a fresh project", () => {
    const result = runInit({ cwd, projectName: "demo" });
    // terafactory-specific files only
    assert.ok(result.created.includes("agentic.config.yaml"));
    assert.ok(result.created.includes("AGENTS.md"));
    assert.ok(result.created.includes("AGENTS.memory.md"));
    assert.ok(result.created.includes("WORKFLOW.md"));
    assert.ok(result.created.includes(".gitignore"));
    assert.ok(result.created.includes(".env.example.tera"));
    assert.ok(result.created.includes(".terafactory/runtime/"));
    assert.ok(result.created.includes("docs/decisions/"));
    // no project scaffold files — those are built by `terafactory build`
    assert.ok(!result.created.includes("package.json"));
    assert.ok(!result.created.includes("tsconfig.json"));
    assert.ok(!result.created.includes("src/index.ts"));
    // files exist on disk
    assert.ok(existsSync(join(cwd, "agentic.config.yaml")));
    assert.ok(existsSync(join(cwd, "AGENTS.md")));
    assert.ok(existsSync(join(cwd, ".env.example.tera")));
    assert.ok(!existsSync(join(cwd, "package.json")));
  });

  it(".env.example.tera contains all adapter env var groups", () => {
    const env = readFileSync(join(cwd, ".env.example.tera"), "utf8");
    assert.doesNotMatch(env, /ANTHROPIC_API_KEY=|OPENAI_API_KEY=|OLLAMA_API_KEY=|VERTEX_TOKEN=/, "no LLM provider env vars — the coding agent brings its own credentials");
    // Tracker
    assert.match(env, /GH_TOKEN=/);
    assert.match(env, /JIRA_API_TOKEN=/);
    assert.match(env, /LINEAR_API_KEY=/);
    // Deploy
    assert.match(env, /VERCEL_TOKEN=/);
    assert.match(env, /FLY_API_TOKEN=/);
    // Observability
    assert.match(env, /SENTRY_AUTH_TOKEN=/);
    assert.match(env, /LANGFUSE_PUBLIC_KEY=/);
    // Research + notify
    assert.match(env, /FIRECRAWL_API_KEY=/);
    assert.match(env, /SLACK_BOT_TOKEN=/);
    assert.match(env, /DISCORD_WEBHOOK_URL=/);
  });

  it("writes the languages it is given, and none guessed for a repository with no code yet (KT-399, KT-727)", () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-init-lang-"));
    try {
      runInit({ cwd: dir, projectName: "demo", languages: ["python", "typescript"] });
      assert.match(readFileSync(join(dir, "agentic.config.yaml"), "utf8"), /^  languages: \[python, typescript\]/m);
      runInit({ cwd: dir, projectName: "demo", languages: [], forceOverwrite: true });
      assert.match(readFileSync(join(dir, "agentic.config.yaml"), "utf8"), /^  languages: \[other\] +# no code yet: set from the repository when its checks are applied$/m, "never typescript for a product not built yet");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("config contains the project name", () => {
    const config = readFileSync(join(cwd, "agentic.config.yaml"), "utf8");
    assert.match(config, /name: "demo"/);
  });

  it("config has no checks yet — setup or the developer adds the project's own (ADR-066)", () => {
    const config = readFileSync(join(cwd, "agentic.config.yaml"), "utf8");
    assert.match(config, /^  commands: \{\}/m);
    assert.doesNotMatch(config, /test_output_format/, "the report belongs to the check that writes it");
  });

  it("config includes the factory block with loop defaults", () => {
    const config = readFileSync(join(cwd, "agentic.config.yaml"), "utf8");
    assert.match(config, /^factory:/m, "factory block must be present");
    assert.match(config, /harness: none/);
    assert.match(config, /autonomy: medium/);
    assert.match(config, /max_attempts: 3/);
    assert.doesNotMatch(config, /^policy:/m, "the old policy block must not be written");
    assert.doesNotMatch(config, /^llm:/m, "no LLM provider block");
  });

  it("config includes the W1-frozen certify/release/evidence/audit/runner blocks and validates cleanly", async () => {
    const config = readFileSync(join(cwd, "agentic.config.yaml"), "utf8");
    assert.match(config, /^certify:/m, "certify block must be present");
    assert.match(config, /^release:/m, "release block must be present");
    assert.match(config, /^evidence:/m, "evidence block must be present");
    assert.match(config, /^audit:/m, "audit block must be present");
    assert.match(config, /^runner:/m, "runner block must be present");

    // The template's values must actually match the config-loader's own
    // defaults — a template drifting from the schema would still "look"
    // right without this round-trip through the real validator.
    const loaded = await loadConfig(cwd, TERAFACTORY_ROOT);
    assert.equal(loaded.certify.on_inconclusive, "not_certified");
    assert.equal(loaded.certify.on_not_run, "not_certified");
    assert.equal(loaded.certify.freshness_ttl_s, 86_400);
    assert.equal(loaded.release.on_inconclusive_health, "rollback");
    assert.equal(loaded.evidence.commit, false);
    assert.equal(loaded.audit.retention_days, 365);
    assert.deepEqual(loaded.runner.by_ticket_class, {});
  });

  it("AGENTS.md contains the fenced terafactory block", () => {
    const agents = readFileSync(join(cwd, "AGENTS.md"), "utf8");
    assert.match(agents, /<!-- terafactory:start -->/);
    assert.match(agents, /<!-- terafactory:end -->/);
    assert.match(agents, /## terafactory/);
  });

  it("writes a WORKFLOW.md with tracker settings and the current standard work, by reference, as its body (KT-161, KT-270)", () => {
    const def = loadWorkflow(join(cwd, "WORKFLOW.md"));
    assert.deepEqual(def.config.tracker, { path: "kanban.md", active_states: ["Ready"], terminal_states: ["Done"], backlog_states: ["Backlog"] });
    assert.equal(def.promptTemplate, "{{ standard_work }}", "a reference, never a copy that freezes the version");
    assert.equal(effectivePromptTemplate(def), STANDARD_WORK.trim());
    // Choosing Claude Code in Settings then works with no WORKFLOW.md edit; the example project pins the same adapter.
    assert.deepEqual(def.config.agent, { read_timeout_ms: 120000 }, "Claude Code's adapter version is terafactory's, not pinned in the project (KT-361)");
    assert.equal(agentCommand(def, "claude-code"), claudeCodeAcpCommand());
    assert.equal((loadWorkflow(join(TERAFACTORY_ROOT, "examples", "demo-spec", "WORKFLOW.md")).config.agent as { commands?: Record<string, string> }).commands, undefined);
  });

  it("the AGENTS.md block no longer says the loop is under construction", () => {
    const agents = readFileSync(join(cwd, "AGENTS.md"), "utf8");
    assert.doesNotMatch(agents, /under construction/i);
    assert.match(agents, /standard work/);
  });

  it("is idempotent — second run skips, never duplicates", () => {
    const result = runInit({ cwd, projectName: "demo" });
    assert.equal(result.created.length, 0);
    assert.ok(result.skipped.length > 0);
    assert.ok(result.skipped.includes("WORKFLOW.md (preserved)"));

    const agents = readFileSync(join(cwd, "AGENTS.md"), "utf8");
    const startCount = (agents.match(/<!-- terafactory:start -->/g) ?? []).length;
    assert.equal(startCount, 1, "fenced block should appear exactly once");
  });

  it(".gitignore appends one fenced block, not duplicates", () => {
    const gi = readFileSync(join(cwd, ".gitignore"), "utf8");
    const startCount = (gi.match(/# terafactory:start/g) ?? []).length;
    assert.equal(startCount, 1);
    assert.match(gi, /\.terafactory\//);
    assert.match(gi, /^\.env$/m, ".gitignore must ignore .env files");
  });

  it("creates renovate.json with expected schema and ignorePaths on a fresh project", () => {
    const renovatePath = join(cwd, "renovate.json");
    assert.ok(existsSync(renovatePath), "renovate.json must be created");
    const content = JSON.parse(readFileSync(renovatePath, "utf8")) as Record<string, unknown>;
    assert.equal(content["$schema"], "https://docs.renovatebot.com/renovate-schema.json");
    assert.ok(Array.isArray(content["ignorePaths"]), "ignorePaths must be an array");
    const paths = content["ignorePaths"] as string[];
    assert.ok(paths.includes("_bmad/**"), "ignorePaths must include _bmad/**");
    assert.ok(paths.includes("_gstack/**"), "ignorePaths must include _gstack/**");
    assert.ok(paths.includes(".terafactory/**"), "ignorePaths must include .terafactory/**");
  });

  it("does not overwrite an existing renovate.json", () => {
    // The file was created in the first test run. Write a sentinel value.
    const renovatePath = join(cwd, "renovate.json");
    writeFileSync(renovatePath, JSON.stringify({ custom: true }));

    const result = runInit({ cwd, projectName: "demo" });
    assert.ok(
      result.skipped.some((s) => s.includes("renovate.json")),
      "second run must skip renovate.json",
    );
    // Original content must be intact.
    const preserved = JSON.parse(readFileSync(renovatePath, "utf8")) as Record<string, unknown>;
    assert.equal(preserved["custom"], true, "consumer content must not be overwritten");
  });
});

describe("the branch install writes as default_base (a consumer project onboarding smoke)", () => {
  const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });
  const repo = (branch: string): string => {
    const root = mkdtempSync(join(tmpdir(), "tera-init-base-"));
    git(root, "init", "-q", "-b", branch);
    git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
    return root;
  };

  it("is the repository's own default, not main, when a clone's origin points at dev", () => {
    const upstream = repo("dev");
    git(upstream, "branch", "main");
    const clone = mkdtempSync(join(tmpdir(), "tera-init-clone-"));
    git(clone, "clone", "-q", upstream, ".");
    assert.equal(detectDefaultBase(clone), "dev");
    runInit({ cwd: clone, projectName: "x" });
    assert.match(readFileSync(join(clone, "agentic.config.yaml"), "utf8"), /default_base: dev\b/);
    rmSync(upstream, { recursive: true, force: true });
    rmSync(clone, { recursive: true, force: true });
  });

  it("takes a conventional name that exists when there is no origin, and main otherwise", () => {
    const local = repo("master");
    assert.equal(detectDefaultBase(local), "master");
    const bare = mkdtempSync(join(tmpdir(), "tera-init-none-"));
    assert.equal(detectDefaultBase(bare), "main", "not a repository: the old default");
    rmSync(local, { recursive: true, force: true });
    rmSync(bare, { recursive: true, force: true });
  });
});

describe("terafactory init and the files the learn step generates", () => {
  it("ignores project-context.md, rendered from the already ignored AGENTS.memory.md, in a new project and in one an older version set up", () => {
    const fresh = mkdtempSync(join(tmpdir(), "tera-init-ignore-"));
    try {
      runInit({ cwd: fresh, projectName: "p" });
      assert.match(readFileSync(join(fresh, ".gitignore"), "utf8"), /^project-context\.md$/m);
      // The block an older version wrote has the memory file but not the rendered one.
      writeFileSync(join(fresh, ".gitignore"), "node_modules/\n# terafactory:start\n.terafactory/\nAGENTS.memory.md\n.env\n# terafactory:end\n");
      const again = runInit({ cwd: fresh, projectName: "p" });
      const gi = readFileSync(join(fresh, ".gitignore"), "utf8");
      assert.match(gi, /^project-context\.md$/m);
      assert.match(gi, /^node_modules\/$/m, "what the project added outside the block stays");
      assert.equal((gi.match(/# terafactory:start/g) ?? []).length, 1);
      assert.ok(again.updated.includes(".gitignore (terafactory block refreshed)"));
      assert.ok(runInit({ cwd: fresh, projectName: "p" }).skipped.includes(".gitignore (terafactory block already present)"), "a block that is current is left alone");
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });
});
