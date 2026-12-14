import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runDoctor } from "../../cli/src/cli/doctor.ts";

// Minimal valid agentic.config.yaml for each tracker / git_host combo.
// Uses the none adapter for everything not under test to avoid
// triggering unrelated adapter-script-missing checks.
function makeConfig(tracker: string, gitHost: string): string {
  return `
project:
  name: test
  languages: [typescript]
  default_base: main
  tracker: ${tracker}
  git_host: ${gitHost}
  deploy: none
  observability: none
  secrets: env-file
  notify: none
  environments: []
  commands:
    install: ""
    build: ""
    test_unit: ""
    test_e2e: ""
    type_check: ""
    lint: ""
    smoke_tests: ""
    test_output_format: none
    test_output_path: test-results.xml
skills: {}
security:
  sast: none
  secrets: none
  deps: none
  halt_on_high: false
test:
  e2e: none
  contract: none
perf:
  provider: none
  thresholds:
    p95_ms: 1000
    error_rate: 0.01
db:
  provider: none
container:
  provider: none
  dockerfile: Dockerfile
research:
  provider: jina
`.trimStart();
}

let baseDir: string;

before(() => { baseDir = mkdtempSync(join(tmpdir(), "tera-doctor-env-")); });
after(() => { rmSync(baseDir, { recursive: true, force: true }); });

function makeConsumerDir(
  tracker: string,
  gitHost: string,
  dotEnvContent?: string,
): string {
  const dir = mkdtempSync(join(baseDir, "project-"));
  writeFileSync(join(dir, "agentic.config.yaml"), makeConfig(tracker, gitHost), "utf8");
  if (dotEnvContent !== undefined) {
    writeFileSync(join(dir, ".env"), dotEnvContent, "utf8");
  }
  return dir;
}

/** Pull env-var checks from a DoctorReport by check name prefix "env:". */
function envChecks(report: Awaited<ReturnType<typeof runDoctor>>) {
  return report.checks.filter((c) => c.name.startsWith("env:"));
}

describe("doctor env-var checks — tracker=jira", () => {
  const JIRA_VARS = ["JIRA_BASE_URL", "JIRA_USER_EMAIL", "JIRA_API_TOKEN"];

  it("fails when Jira vars are absent and no .env exists", async () => {
    const dir = makeConsumerDir("jira", "none");
    // Scrub any jira vars that might be in the test shell env.
    const saved: Record<string, string | undefined> = {};
    for (const v of JIRA_VARS) { saved[v] = process.env[v]; delete process.env[v]; }
    try {
      const report = await runDoctor(dir);
      const jiraChecks = envChecks(report).filter((c) => JIRA_VARS.some((v) => c.name === `env: ${v}`));
      assert.equal(jiraChecks.length, 3, "expect 3 jira env checks");
      assert.ok(jiraChecks.every((c) => !c.ok), "all jira env checks fail when vars absent");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v !== undefined) process.env[k] = v;
      }
    }
  });

  it("passes when Jira vars are in .env", async () => {
    const dir = makeConsumerDir(
      "jira",
      "none",
      [
        "JIRA_BASE_URL=https://example.atlassian.net",
        "JIRA_USER_EMAIL=user@example.com",
        "JIRA_API_TOKEN=ATATT3xsecret",
      ].join("\n") + "\n",
    );
    const saved: Record<string, string | undefined> = {};
    for (const v of JIRA_VARS) { saved[v] = process.env[v]; delete process.env[v]; }
    try {
      const report = await runDoctor(dir);
      const jiraChecks = envChecks(report).filter((c) => JIRA_VARS.some((v) => c.name === `env: ${v}`));
      assert.equal(jiraChecks.length, 3);
      assert.ok(jiraChecks.every((c) => c.ok), "all jira env checks pass when .env has vars");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v !== undefined) process.env[k] = v;
      }
    }
  });

  it("passes when Jira vars are in shell env (no .env)", async () => {
    const dir = makeConsumerDir("jira", "none");
    const saved: Record<string, string | undefined> = {};
    for (const v of JIRA_VARS) { saved[v] = process.env[v]; }
    process.env["JIRA_BASE_URL"] = "https://example.atlassian.net";
    process.env["JIRA_USER_EMAIL"] = "user@example.com";
    process.env["JIRA_API_TOKEN"] = "ATATT3xsecret";
    try {
      const report = await runDoctor(dir);
      const jiraChecks = envChecks(report).filter((c) => JIRA_VARS.some((v) => c.name === `env: ${v}`));
      assert.ok(jiraChecks.every((c) => c.ok), "passes when vars in shell env");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v !== undefined) process.env[k] = v; else delete process.env[k];
      }
    }
  });
});

describe("doctor env-var checks — tracker=linear", () => {
  it("reports LINEAR_API_KEY missing", async () => {
    const dir = makeConsumerDir("linear", "none");
    const saved = process.env["LINEAR_API_KEY"];
    delete process.env["LINEAR_API_KEY"];
    try {
      const report = await runDoctor(dir);
      const check = envChecks(report).find((c) => c.name === "env: LINEAR_API_KEY");
      assert.ok(check, "LINEAR_API_KEY check exists");
      assert.equal(check!.ok, false);
      assert.ok(check!.detail?.includes("Linear"), "detail mentions Linear");
    } finally {
      if (saved !== undefined) process.env["LINEAR_API_KEY"] = saved;
    }
  });
});

/** Runs `fn` with a gh on the PATH that is signed in (exit 0) or not (exit 1), and no GH_TOKEN in the shell. */
async function withGh<T>(signedIn: boolean, fn: () => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "tera-fake-gh-"));
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nexit ${signedIn ? 0 : 1}\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const saved = { token: process.env["GH_TOKEN"], path: process.env["PATH"] };
  delete process.env["GH_TOKEN"];
  process.env["PATH"] = `${dir}:${saved.path}`;
  try {
    return await fn();
  } finally {
    if (saved.token !== undefined) process.env["GH_TOKEN"] = saved.token;
    process.env["PATH"] = saved.path;
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("doctor env-var checks — git_host=github", () => {
  it("requires GH_TOKEN when gh is not signed in, and says either will do", async () => {
    const dir = makeConsumerDir("none", "github");
    const check = await withGh(false, async () => envChecks(await runDoctor(dir)).find((c) => c.name === "env: GH_TOKEN"));
    assert.ok(check, "GH_TOKEN check exists");
    assert.equal(check!.ok, false);
    assert.match(check!.detail ?? "", /or sign in with gh auth login/);
  });

  it("passes without GH_TOKEN when gh is signed in, as the GitHub adapters use its sign-in", async () => {
    const dir = makeConsumerDir("none", "github");
    const check = await withGh(true, async () => envChecks(await runDoctor(dir)).find((c) => c.name === "env: GH_TOKEN"));
    assert.equal(check?.ok, true);
  });

  it("passes when GH_TOKEN is set via .env", async () => {
    const dir = makeConsumerDir("none", "github", "GH_TOKEN=ghp_testtoken\n");
    const check = await withGh(false, async () => envChecks(await runDoctor(dir)).find((c) => c.name === "env: GH_TOKEN"));
    assert.ok(check, "GH_TOKEN check exists");
    assert.equal(check!.ok, true);
  });
});

describe("doctor env-var checks — GH_TOKEN deduplication", () => {
  it("reports GH_TOKEN only once when tracker=github AND git_host=github", async () => {
    const dir = makeConsumerDir("github", "github");
    const saved = process.env["GH_TOKEN"];
    delete process.env["GH_TOKEN"];
    try {
      const report = await runDoctor(dir);
      const ghChecks = envChecks(report).filter((c) => c.name === "env: GH_TOKEN");
      assert.equal(ghChecks.length, 1, "GH_TOKEN appears exactly once");
    } finally {
      if (saved !== undefined) process.env["GH_TOKEN"] = saved;
    }
  });
});

describe("doctor env-var checks — tracker=none produces no env checks", () => {
  it("no env checks when both tracker and git_host are none", async () => {
    const dir = makeConsumerDir("none", "none");
    const report = await runDoctor(dir);
    assert.equal(envChecks(report).length, 0, "no env checks for none adapters");
  });
});

describe("doctor on the hosted platform (KT-354)", () => {
  it("takes the organization's GitHub App installation for GitHub, where a person's machine needs a token or gh sign-in", async () => {
    const dir = makeConsumerDir("none", "github", "GITHUB_APP_INSTALLATION_ID=77\n");
    const saved = { GH_TOKEN: process.env["GH_TOKEN"], GH_CONFIG_DIR: process.env["GH_CONFIG_DIR"] };
    delete process.env["GH_TOKEN"];
    process.env["GH_CONFIG_DIR"] = join(dir, "no-gh");
    try {
      const token = (r: Awaited<ReturnType<typeof runDoctor>>) => r.checks.find((c) => c.name === "env: GH_TOKEN");
      assert.equal(token(await runDoctor(dir))?.ok, false, "a machine with neither a token nor gh signed in");
      assert.equal(token(await runDoctor(dir, { hosted: true }))?.ok, true, "the platform's App installation stands in for it");
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  it("reports what AGENTS.md says against the loop as advice: it fails allOk, never the environment", async () => {
    const dir = makeConsumerDir("none", "none");
    writeFileSync(join(dir, "AGENTS.md"), "# Agents\n\n- **One branch per epic**, one commit per story, one PR per epic.\n");
    const report = await runDoctor(dir);
    const advice = report.checks.filter((c) => c.name.includes("contradicts the loop"));
    assert.ok(advice.length > 0 && advice.every((c) => c.advisory === true && !c.ok));
    assert.equal(report.environmentOk, report.checks.filter((c) => !c.advisory).every((c) => c.ok), "the environment is judged without them");
    assert.equal(report.allOk, false);
  });
});

describe("doctor proves the credentials, not only that they are set (KT-423)", () => {
  it("reports a token the tracker does not accept, with where to fix it, and asks nothing when not live", async () => {
    const dir = makeConsumerDir("jira", "none", ["JIRA_BASE_URL=http://127.0.0.1:9", "JIRA_USER_EMAIL=bot@example.test", "JIRA_API_TOKEN=wrong-token"].join("\n") + "\n");
    writeFileSync(join(dir, "agentic.config.yaml"), makeConfig("jira", "none").replace("  tracker: jira\n", "  tracker: jira\n  tracker_key: ABC\n"), "utf8");
    const saved = { JIRA_BASE_URL: process.env["JIRA_BASE_URL"], JIRA_USER_EMAIL: process.env["JIRA_USER_EMAIL"], JIRA_API_TOKEN: process.env["JIRA_API_TOKEN"] };
    Object.assign(process.env, { JIRA_BASE_URL: "http://127.0.0.1:9", JIRA_USER_EMAIL: "bot@example.test", JIRA_API_TOKEN: "wrong-token" });
    try {
      const offline = await runDoctor(dir);
      assert.equal(offline.checks.some((c) => c.name.includes("accepts the credentials")), false, "nothing is asked of the tracker unless live");
      const live = await runDoctor(dir, { live: true });
      const check = live.checks.find((c) => c.name === "tracker accepts the credentials (jira)");
      assert.ok(check, "the live check is reported");
      assert.equal(check.ok, false);
      assert.match(check.detail ?? "", /docs\/credentials\.md/);
      assert.doesNotMatch(check.detail ?? "", /wrong-token/, "the token is never echoed");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
