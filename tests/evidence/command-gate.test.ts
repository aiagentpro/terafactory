// Command gates (W2-CERT-001, FR-VERIFY-01/03): a required
// `command.<name>` gate runs the trusted policy's command and always leaves
// exactly one evidence record — PASS, FAIL, NOT_RUN or INCONCLUSIVE.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { loadConfigFromText } from "../../cli/src/config/config-loader.ts";
import { afterInstall, runCheck, runCommandGates, unreachableNeeds, type GateExec } from "../../cli/src/evidence/command-gate.ts";
import { createServer, type AddressInfo, type Server } from "node:net";
import type { ServiceProvider } from "../../cli/src/runtime/runner/services.ts";
import { registerSecretValues } from "../../cli/src/harness/redaction.ts";
import type { TrustedPolicy } from "../../cli/src/certify/policy-ref.ts";
import { BASE, COMMIT, newStore, POLICY_DIGEST, tempRepo, TREE } from "./helpers.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

async function policyWith(commands: Record<string, string>, gates: readonly string[]): Promise<TrustedPolicy> {
  const lines = Object.entries(commands).map(([k, v]) => `    ${k}: ${JSON.stringify(v)}`).join("\n");
  const text = `project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:\n${lines}\ncertify:\n  required_gates: [${gates.join(", ")}]\n`;
  return { ref: "refs/heads/main:agentic.config.yaml", commit: COMMIT, digest: POLICY_DIGEST, config: await loadConfigFromText(text, REPO_ROOT) };
}

async function run(policy: TrustedPolicy, timeoutMs = 10_000) {
  const repo = tempRepo("tera-command-gate-");
  const store = newStore(repo);
  try {
    const records = await runCommandGates({ store, policy, worktree: repo, subject: { commit: COMMIT, tree: TREE, base: BASE }, runId: "run-1", unitId: "U-1", attemptNo: 1, timeoutMs });
    // Read before the repository is removed.
    const logs = records.map((r) => (r.artifacts?.[0] ? readFileSync(store.blobPath(r.artifacts[0].digest)!, "utf8") : ""));
    return { records, log: (i: number) => logs[i]! };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

describe("runCommandGates", () => {
  it("records PASS and FAIL from the exit code, only for command.* gates, in policy order", async () => {
    const policy = await policyWith({ test_unit: "echo fine", lint: "echo broken >&2; exit 3" }, ["command.test_unit", "ci.build", "command.lint"]);
    const repo = tempRepo("tera-command-gate-");
    const store = newStore(repo);
    try {
      const records = await runCommandGates({ store, policy, worktree: repo, subject: { commit: COMMIT, tree: TREE, base: BASE }, runId: "run-1", unitId: "U-1", attemptNo: 1, timeoutMs: 10_000 });
      assert.deepEqual(records.map((r) => [r.gate_id, r.outcome]), [["command.test_unit", "PASS"], ["command.lint", "FAIL"]]);
      assert.equal(records[1]!.summary?.["exit_code"], 3);
      assert.match(String(records[1]!.summary?.["output_tail"]), /broken/);
      assert.equal(records[0]!.producer.policy_digest, POLICY_DIGEST);
      assert.equal(records[0]!.freshness_ttl_s, policy.config.certify.freshness_ttl_s);
      assert.equal(store.lookupGate(TREE, "command.lint").state, "recorded", "the record is persisted, not just returned");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("runs each named check as its own gate, each read against its own report (ADR-066, KT-196)", async () => {
    const text = `project:\n  name: t\n  languages: [python, typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:
    backend-checks:
      run: "mkdir -p api && printf '<testsuite><testcase classname=\\"t\\" name=\\"test_orders\\"/></testsuite>' > api/report.xml"
      report: { format: junit-xml, path: api/report.xml }
    dashboard-checks: "echo lint failed >&2; exit 1"
certify:\n  required_gates: [command.backend-checks, command.dashboard-checks]\n`;
    const { records } = await run({ ref: "refs/heads/main:agentic.config.yaml", commit: COMMIT, digest: POLICY_DIGEST, config: await loadConfigFromText(text, REPO_ROOT) });
    assert.deepEqual(records.map((r) => [r.gate_id, r.outcome]), [["command.backend-checks", "PASS"], ["command.dashboard-checks", "FAIL"]], "a failure names the check that failed");
    const tests = records[0]!.summary?.["tests"] as { status: string; results: { name: string; outcome: string }[] };
    assert.equal(tests.status, "parsed");
    assert.deepEqual(tests.results.map((t) => [t.name, t.outcome]), [["test_orders", "PASS"]]);
    assert.equal(records[1]!.summary?.["tests"], undefined, "a check with no report is judged as a whole");
  });

  it("reads a report path that is a glob as every file it matches, one per module, and not a stale one", async () => {
    const case_ = (name: string, outcome: string) => `<testsuite><testcase classname=\\"t\\" name=\\"${name}\\">${outcome}</testcase></testsuite>`;
    const text = `project:\n  name: t\n  languages: [java]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:
    unit:
      run: "mkdir -p core/target/surefire-reports app/target/failsafe-reports node_modules/x/target/surefire-reports && printf '${case_("coreTest", "")}' > core/target/surefire-reports/TEST-a.xml && printf '${case_("appIT", "<failure/>")}' > app/target/failsafe-reports/TEST-b.xml && printf '${case_("ignored", "")}' > node_modules/x/target/surefire-reports/TEST-c.xml"
      report: { format: junit-xml, path: "**/target/{surefire,failsafe}-reports/TEST-*.xml" }
certify:\n  required_gates: [command.unit]\n`;
    const repo = tempRepo("tera-command-gate-");
    mkdirSync(join(repo, "core/target/surefire-reports"), { recursive: true });
    writeFileSync(join(repo, "core/target/surefire-reports/TEST-stale.xml"), '<testsuite><testcase name="stale"/></testsuite>');
    try {
      const policy = { ref: "refs/heads/main:agentic.config.yaml", commit: COMMIT, digest: POLICY_DIGEST, config: await loadConfigFromText(text, REPO_ROOT) };
      const records = await runCommandGates({ store: newStore(repo), policy, worktree: repo, subject: { commit: COMMIT, tree: TREE, base: BASE }, runId: "run-1", unitId: "U-1", attemptNo: 1, timeoutMs: 10_000 });
      const tests = records[0]!.summary?.["tests"] as { status: string; results: { name: string; outcome: string }[] };
      assert.equal(tests.status, "parsed");
      assert.deepEqual(tests.results.map((t) => [t.name, t.outcome]), [["appIT", "FAIL"], ["coreTest", "PASS"]]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  describe("a check of steps (KT-208, ADR-066 D9)", () => {
    const stepsPolicy = async (steps: string) => ({ ref: "refs/heads/main:agentic.config.yaml", commit: COMMIT, digest: POLICY_DIGEST, config: await loadConfigFromText(`project:\n  name: t\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:\n    backend:\n      steps:\n${steps}\n      env: { CHECK_ENV: set }\n      report: { format: junit-xml, path: r.xml }\ncertify:\n  required_gates: [command.backend]\n`, REPO_ROOT) });
    const REPORT = `printf '<testsuite><testcase name="t1"/></testsuite>' > r.xml`;

    it("runs every step even when an earlier one failed, records each, and reads the tests' report", async () => {
      const { records, log } = await run(await stepsPolicy(`        - { name: install, run: "true", setup: true }\n        - { name: typecheck, run: "echo 'app.py:3: error: bad [arg-type]'; exit 1" }\n        - { name: tests, run: "test \\"$CHECK_ENV\\" = set && ${REPORT.replaceAll('"', '\\"')}" }`));
      const r = records[0]!;
      assert.equal(r.outcome, "FAIL");
      assert.deepEqual(r.summary?.["steps"], [{ name: "install", outcome: "PASS", exit_code: 0, setup: true }, { name: "typecheck", outcome: "FAIL", exit_code: 1 }, { name: "tests", outcome: "PASS", exit_code: 0 }]);
      assert.equal((r.summary?.["tests"] as { status: string }).status, "parsed", "the tests ran and reported, though the type check failed first");
      assert.match(log(0), /### typecheck\napp\.py:3: error: bad \[arg-type\]/);
    });

    it("stops as the environment's when a setup step fails, leaving the rest not run", async () => {
      const { records } = await run(await stepsPolicy(`        - { name: install, run: "exit 2", setup: true }\n        - { name: tests, run: "true" }`));
      const r = records[0]!;
      assert.equal(r.outcome, "INCONCLUSIVE");
      assert.deepEqual([r.summary?.["reason"], r.summary?.["detail"]], ["environment_unavailable", 'the setup step "install" failed, so the check\'s other steps did not run']);
      assert.deepEqual((r.summary?.["steps"] as { outcome: string }[]).map((x) => x.outcome), ["FAIL", "NOT_RUN"]);
    });

    it("refuses a check with both a script and steps, or neither", async () => {
      await assert.rejects(stepsPolicy(`        - { name: a, run: "true" }\n      run: "true"`), /project\.commands\.backend needs exactly one of run and steps/);
    });
  });

  describe("a check whose own tool is not installed (KT-200 AC3)", () => {
    it("is INCONCLUSIVE environment_unavailable naming the tool, while a missing script of the project's own stays the change's FAIL", async () => {
      const { records } = await run(await policyWith({ backend: "tera-no-such-tool-7 run tests", lint: "./scripts/removed-by-the-change.sh" }, ["command.backend", "command.lint"]));
      assert.equal(records[0]!.outcome, "INCONCLUSIVE");
      assert.deepEqual([records[0]!.summary?.["reason"], records[0]!.summary?.["detail"], records[0]!.summary?.["missing_tools"]], ["environment_unavailable", "not installed where the check runs: tera-no-such-tool-7", ["tera-no-such-tool-7"]]);
      assert.equal(records[1]!.outcome, "FAIL", "a script path is the project's own: the change may have removed it");
    });
  });

  describe("a check run on a toolchain that is not the version the project pins (ADR-095)", () => {
    it("is INCONCLUSIVE environment_unavailable naming the mismatch, never the change's FAIL", async () => {
      const { records } = await run(await policyWith({ backend: "echo 'go: go.mod requires go >= 1.26 (running go 1.19.8; GOTOOLCHAIN=local)' >&2; exit 1", lint: "echo 'lint: 3 problems'; exit 1" }, ["command.backend", "command.lint"]));
      assert.equal(records[0]!.outcome, "INCONCLUSIVE");
      assert.deepEqual([records[0]!.summary?.["reason"], records[0]!.summary?.["detail"]], ["environment_unavailable", "the toolchain where the check runs is not the version the project needs: go: go.mod requires go >= 1.26 (running go 1.19.8; GOTOOLCHAIN=local)"]);
      assert.equal(records[1]!.outcome, "FAIL", "a check that failed on its own words stays the change's");
    });
  });

  describe("services terafactory starts for a check (KT-200 AC2)", () => {
    const freePort = async (): Promise<number> => {
      const probe = createServer();
      await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
      const port = (probe.address() as AddressInfo).port;
      await new Promise<void>((r) => probe.close(() => r()));
      return port;
    };
    const policyFor = async (port: number) => ({ ref: "refs/heads/main:agentic.config.yaml", commit: COMMIT, digest: POLICY_DIGEST, config: await loadConfigFromText(`project:\n  name: t\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:\n    backend:\n      run: "echo tested"\n      needs: [{ name: db, host: 127.0.0.1, port: ${port}, image: "postgres:16", container_port: 5432, env: { POSTGRES_PASSWORD: app } }]\ncertify:\n  required_gates: [command.backend]\n`, REPO_ROOT) });
    const gate = async (policy: TrustedPolicy, services: ServiceProvider, servicesIsolated = false) => {
      const repo = tempRepo("tera-services-");
      try {
        return (await runCommandGates({ store: newStore(repo), policy, worktree: repo, subject: { commit: COMMIT, tree: TREE, base: BASE }, runId: "r", unitId: "U", attemptNo: 1, timeoutMs: 10_000, services, ...(servicesIsolated ? { servicesIsolated } : {}) }))[0]!;
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    };

    it("starts the check's own service from its CI image, runs the check against it, and stops it after", async () => {
      const port = await freePort();
      const own = port;
      const log: string[] = [];
      let server: Server | undefined;
      const services: ServiceProvider = {
        async start(needs, probe) {
          log.push(`start ${needs.map((n) => `${n.name}=${n.image}`).join(",")}`);
          server = createServer((s) => s.end());
          await new Promise<void>((r) => server!.listen(own, "127.0.0.1", r));
          const here = needs.map((n) => ({ ...n, host: "127.0.0.1", port: own }));
          log.push(`unmet after start: ${(await probe(here)).length}`);
          return { started: ["db"], failed: [], needs: here, env: (e) => e, stop: () => { log.push("stop"); server!.close(); } };
        },
      };
      const r = await gate(await policyFor(port), services);
      assert.equal(r.outcome, "PASS");
      assert.deepEqual(r.summary?.["services_started"], ["db"]);
      assert.deepEqual(log, ["start db=postgres:16", "unmet after start: 0", "stop"]);
      assert.doesNotMatch(JSON.stringify(r), /POSTGRES_PASSWORD|"app"/, "the service's environment never enters evidence");
    });

    it("fails a check that fails against a service started where it was not declared, as in a sandbox, rather than blaming the machine (KT-490)", async () => {
      const declared = await freePort();
      const moved = await freePort();
      let server: Server | undefined;
      const services: ServiceProvider = {
        async start(needs) {
          server = createServer((s) => s.end());
          await new Promise<void>((r) => server!.listen(moved, "127.0.0.1", r));
          return { started: ["db"], failed: [], needs: needs.map((n) => ({ ...n, port: moved })), env: (e) => e, stop: () => { server!.close(); } };
        },
      };
      const policy = await policyFor(declared);
      const failing = { ...policy, config: { ...policy.config, project: { ...policy.config.project, commands: { backend: { ...(policy.config.project.commands["backend"] as object), run: "exit 1" } } } } } as TrustedPolicy;
      const r = await gate(failing, services, true);
      assert.equal(r.outcome, "FAIL", "the service answered where it was started: the change failed, not the machine");
    });

    it("stays INCONCLUSIVE environment_unavailable, naming why, when the service cannot be started", async () => {
      const port = await freePort();
      let stopped = 0;
      const services: ServiceProvider = { start: async () => ({ started: [], failed: [{ name: "db", detail: "docker could not start postgres:16: pull access denied" }], needs: [], env: (e) => e, stop: () => { stopped++; } }) };
      const r = await gate(await policyFor(port), services);
      assert.equal(r.outcome, "INCONCLUSIVE");
      assert.equal(r.summary?.["reason"], "environment_unavailable");
      assert.match(String(r.summary?.["detail"]), new RegExp(`before the check ran: db at 127\\.0\\.0\\.1:${port}; docker could not start postgres:16: pull access denied`));
      assert.equal(stopped, 1);
    });
  });

  describe("a check's declared needs (KT-199)", () => {
    const needsPolicy = async (needs: string) => ({ ref: "refs/heads/main:agentic.config.yaml", commit: COMMIT, digest: POLICY_DIGEST, config: await loadConfigFromText(`project:\n  name: t\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:\n    backend:\n      run: "make test-unit"\n      needs: ${needs}\ncertify:\n  required_gates: [command.backend]\n`, REPO_ROOT) });
    const PG = "[{ name: postgres, port: 5433 }]";
    // Answers the probes and the check as scripted, recording what ran.
    const scripted = (answers: { probe: number[]; check: number }) => {
      const ran: string[] = [];
      const probes = [...answers.probe];
      const exec: GateExec = async (command) => {
        const probe = command.includes("/dev/tcp/");
        ran.push(probe ? "probe" : command);
        return { exitCode: probe ? probes.shift() ?? 0 : answers.check, timedOut: false, output: probe ? "" : "psycopg.OperationalError: connection refused" };
      };
      return { exec, ran };
    };
    const gates = async (policy: TrustedPolicy, exec: GateExec) => {
      const repo = tempRepo("tera-needs-");
      try {
        return await runCommandGates({ store: newStore(repo), policy, worktree: repo, subject: { commit: COMMIT, tree: TREE, base: BASE }, runId: "r", unitId: "U", attemptNo: 1, timeoutMs: 10_000, exec });
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    };

    it("does not run a check whose need is down: INCONCLUSIVE environment_unavailable, naming it", async () => {
      const { exec, ran } = scripted({ probe: [1], check: 0 });
      const [r] = await gates(await needsPolicy(PG), exec);
      assert.equal(r!.outcome, "INCONCLUSIVE");
      assert.equal(r!.summary?.["reason"], "environment_unavailable");
      assert.match(String(r!.summary?.["detail"]), /before the check ran: postgres at localhost:5433/);
      assert.deepEqual(r!.summary?.["unmet"], [{ name: "postgres", host: "localhost", port: 5433 }]);
      assert.deepEqual(ran, ["probe"], "the check itself never ran");
    });

    it("turns a failure into environment_unavailable when the need went away, keeping the output; a failure with it up stays FAIL", async () => {
      const gone = scripted({ probe: [0, 1], check: 1 });
      const [r] = await gates(await needsPolicy(PG), gone.exec);
      assert.equal(r!.outcome, "INCONCLUSIVE");
      assert.match(String(r!.summary?.["detail"]), /after the check failed: postgres/);
      assert.match(String(r!.summary?.["output_tail"]), /connection refused/);
      const up = scripted({ probe: [0, 0], check: 1 });
      assert.equal((await gates(await needsPolicy(PG), up.exec))[0]!.outcome, "FAIL", "the change's own failure goes back to the agent");
      assert.deepEqual(up.ran, ["probe", "make test-unit", "probe"]);
    });

    it("runs the check when the shell cannot probe (no bash, no nc): it cannot tell, so it does not block", async () => {
      const { exec } = scripted({ probe: [2], check: 0 });
      assert.equal((await gates(await needsPolicy(PG), exec))[0]!.outcome, "PASS");
    });

    it("probes a real service: a listening port is up, a closed one is not", async () => {
      const server = createServer((socket) => socket.end());
      await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
      const port = (server.address() as AddressInfo).port;
      try {
        const need = { name: "db", host: "127.0.0.1", port };
        assert.deepEqual(await unreachableNeeds([need], process.cwd(), process.env), []);
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
        assert.deepEqual(await unreachableNeeds([need], process.cwd(), process.env), [need]);
      } finally {
        if (server.listening) server.close();
      }
    });

    it("refuses a need whose host could carry shell text", async () => {
      await assert.rejects(needsPolicy(`[{ name: db, host: "x; rm -rf /", port: 5432 }]`), /schema validation/);
    });
  });

  it("records NOT_RUN when the policy requires a command the project does not configure", async () => {
    const { records } = await run(await policyWith({ test_unit: "true" }, ["command.lint", "command.no_such_command"]));
    assert.deepEqual(records.map((r) => r.outcome), ["NOT_RUN", "NOT_RUN"]);
    assert.equal(records[0]!.summary?.["reason"], "not_configured");
  });

  it("records INCONCLUSIVE for a command cut off at its time limit, children included", async () => {
    const started = Date.now();
    const { records } = await run(await policyWith({ test_unit: "sleep 30 & wait" }, ["command.test_unit"]), 300);
    assert.equal(records[0]!.outcome, "INCONCLUSIVE");
    assert.equal(records[0]!.summary?.["timed_out"], true);
    assert.ok(Date.now() - started < 10_000);
  });

  it("redacts secrets from the stored log and the summary", async () => {
    const secret = "sk-command-gate-synthetic-0123456789";
    registerSecretValues([secret]);
    const { records, log } = await run(await policyWith({ test_unit: `echo token=${secret}; exit 1` }, ["command.test_unit"]));
    assert.equal(log(0).includes(secret), false);
    assert.equal(JSON.stringify(records[0]).includes(secret), false);
  });
});

describe("a check's declared secrets (KT-320)", () => {
  it("gives a check the secrets it declares and no others, and keeps every value out of evidence", async () => {
    const value = "pw-TEST-only-c4f2e8";
    const config = await loadConfigFromText(`project:\n  name: t\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:\n    backend:\n      run: "echo db=$TEST_DB_PASSWORD"\n      secrets: [TEST_DB_PASSWORD]\n    lint:\n      run: "echo db=[$TEST_DB_PASSWORD]"\ncertify:\n  required_gates: [command.backend, command.lint]\n`, REPO_ROOT);
    const policy = { ref: "refs/heads/main:agentic.config.yaml", commit: COMMIT, digest: POLICY_DIGEST, config };
    const repo = tempRepo("tera-gate-secrets-");
    const asked: string[][] = [];
    try {
      const results = await runCommandGates({
        store: newStore(repo), policy, worktree: repo, subject: { commit: COMMIT, tree: TREE, base: BASE }, runId: "r", unitId: "U", attemptNo: 1, timeoutMs: 10_000,
        env: { PATH: process.env["PATH"] },
        secrets: (names) => {
          asked.push([...names]);
          registerSecretValues([value]);
          return Object.fromEntries(names.map((n) => [n, value]));
        },
      });
      const by = Object.fromEntries(results.map((r) => [r.gate_id, r]));
      assert.deepEqual(asked, [["TEST_DB_PASSWORD"]], "only the check that declares it is given it");
      assert.equal(by["command.backend"]!.outcome, "PASS");
      assert.doesNotMatch(JSON.stringify(by["command.backend"]), new RegExp(value), "the value never enters evidence");
      assert.match(String(by["command.lint"]!.summary?.["output_tail"]), /db=\[\]/, "a check that does not declare it sees nothing");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("a project's declared install runs before its checks (KT-724)", () => {
  // The install writes a marker as pip writes the environment: the checks after it pass only where it ran first.
  const INSTALLED = "test -f .installed";
  const stepNames = (r: { summary?: Record<string, unknown> }): string[] => ((r.summary?.["steps"] as { name: string }[] | undefined) ?? []).map((s) => s.name);

  it("runs the declared pip install as the pass's first setup step, once, and the checks after it on what it installed", async () => {
    const { records, log } = await run(await policyWith({ install: ": pip install -e .; touch .installed", test_unit: INSTALLED, lint: INSTALLED }, ["command.test_unit", "command.lint"]));
    assert.deepEqual(records.map((r) => [r.gate_id, r.outcome]), [["command.test_unit", "PASS"], ["command.lint", "PASS"]]);
    assert.deepEqual(stepNames(records[0]!), ["install", "check"]);
    assert.deepEqual(stepNames(records[1]!), [], "installed once for the pass");
    assert.match(records[0]!.producer.command, /pip install -e \./, "the record names the install that ran");
    assert.match(log(0), /### install/);
  });

  it("holds the checks INCONCLUSIVE, never failed, when the install itself fails, and tries it again for the next check", async () => {
    const { records } = await run(await policyWith({ install: ": pip install -e .; exit 1", test_unit: "true", lint: "true" }, ["command.test_unit", "command.lint"]));
    for (const r of records) {
      assert.equal(r.outcome, "INCONCLUSIVE");
      assert.match(String(r.summary?.["detail"]), /setup step "install" failed/);
      assert.deepEqual(stepNames(r), ["install", "check"]);
    }
  });

  it("runs any stack's install but Node's first: mix, dart pub, cabal", async () => {
    for (const install of ["mix deps.get", "dart pub get", "cabal update"]) {
      const { records } = await run(await policyWith({ install: `: ${install}; touch .installed`, test_unit: INSTALLED }, ["command.test_unit"]));
      assert.deepEqual([records[0]!.outcome, stepNames(records[0]!)], ["PASS", ["install", "check"]], install);
    }
  });

  it("leaves a Node install to the dependency layer where there is one, and the install check itself, as they were", async () => {
    const layered = await policyWith({ install: "npm ci", test_unit: "true" }, ["command.test_unit"]);
    const node = await run({ ...layered, config: { ...layered.config, factory: { ...layered.config.factory, runner: "docker" } } });
    assert.deepEqual(stepNames(node.records[0]!), []);
    const own = await run(await policyWith({ install: ": pip install .; touch .installed", test_unit: INSTALLED }, ["command.install", "command.test_unit"]));
    assert.deepEqual(own.records.map((r) => [r.gate_id, r.outcome, stepNames(r).length]), [["command.install", "PASS", 0], ["command.test_unit", "PASS", 2]]);
  });

  it("runs a Node install first on the local runner, which has no dependency layer", async () => {
    const local = await run(await policyWith({ install: ": npm ci; touch .installed", test_unit: INSTALLED }, ["command.test_unit"]));
    assert.deepEqual(local.records.map((r) => [r.outcome, stepNames(r)]), [["PASS", ["install", "check"]]]);
  });

  it("gives each workspace's checks that workspace's install, and the plain install to the rest", async () => {
    const { records } = await run(await policyWith({
      web_install: ": web; touch .web", api_install: ": api; touch .api", install: ": root; touch .root",
      web_test_unit: "test -f .web", api_test_unit: "test -f .api", other_test_unit: "test -f .root",
    }, ["command.web_test_unit", "command.api_test_unit", "command.other_test_unit"]));
    assert.deepEqual(records.map((r) => [r.gate_id, r.outcome, stepNames(r)]), [
      ["command.web_test_unit", "PASS", ["install", "check"]], ["command.api_test_unit", "PASS", ["install", "check"]], ["command.other_test_unit", "PASS", ["install", "check"]],
    ]);
  });

  it("leaves a check that prepares its own machine, as its CI does, to its own setup steps", () => {
    const check = { run: "pip install .\npytest", steps: [{ name: "deps", run: "pip install .", setup: true }, { name: "tests", run: "pytest" }] };
    assert.equal(afterInstall(check, { run: "pip install -e ." }), check);
    assert.deepEqual(afterInstall({ run: "pytest" }, { run: "pip install -e ." }).steps, [{ name: "install", run: "pip install -e .", setup: true }, { name: "check", run: "pytest" }]);
  });
});

describe("a check narrowed to the change (KT-468, ADR-092)", () => {
  const narrowPolicy = async (check: string) => ({ ref: "refs/heads/main:agentic.config.yaml", commit: COMMIT, digest: POLICY_DIGEST, config: await loadConfigFromText(`project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:\n    test_unit:\n${check}\ncertify:\n  required_gates: [command.test_unit]\n`, REPO_ROOT) });
  const runOn = async (policy: TrustedPolicy, changedFiles?: readonly string[]) => {
    const repo = tempRepo("tera-command-gate-");
    const store = newStore(repo);
    try {
      const records = await runCommandGates({ store, policy, worktree: repo, subject: { commit: COMMIT, tree: TREE, base: BASE }, runId: "run-1", unitId: "U-1", attemptNo: 1, timeoutMs: 10_000, ...(changedFiles ? { changedFiles } : {}) });
      return { records, log: records[0]!.artifacts?.[0] ? readFileSync(store.blobPath(records[0]!.artifacts[0].digest)!, "utf8") : "" };
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  };

  it("runs the narrow command on the changed files, quoted, and records the run as narrow", async () => {
    const policy = await narrowPolicy(`      run: "echo whole suite"\n      narrow: "printf '%s|' related {files}"`);
    const { records, log } = await runOn(policy, ["src/a.ts", "src/it's b.ts"]);
    assert.equal(records[0]!.outcome, "PASS");
    assert.equal(records[0]!.scope, "narrow");
    assert.equal(log, "related|src/a.ts|src/it's b.ts|", "each file one word, whatever it is named");
    assert.match(records[0]!.producer.command, /related 'src\/a\.ts'/, "the record names the command that ran");
  });

  it("runs the whole check, recorded as full, with no changed files to narrow to or none given", async () => {
    const policy = await narrowPolicy(`      run: "echo whole suite"\n      narrow: "echo related {files}"`);
    for (const files of [undefined, []]) {
      const { records, log } = await runOn(policy, files);
      assert.equal(records[0]!.scope, "full");
      assert.equal(log.trim(), "whole suite");
    }
  });

  it("runs a check with no narrow command whole, recorded as full, whatever changed", async () => {
    const { records } = await runOn(await policyWith({ test_unit: "echo whole" }, ["command.test_unit"]), ["src/a.ts"]);
    assert.equal(records[0]!.scope, "full");
  });

  it("keeps a check of steps' setup steps before its narrow command", async () => {
    const policy = await narrowPolicy(`      steps:\n        - { name: install, run: "echo installed", setup: true }\n        - { name: lint, run: "echo linted" }\n        - { name: tests, run: "echo all tests" }\n      narrow: "echo related {files}"`);
    const { records, log } = await runOn(policy, ["a.ts"]);
    assert.equal(records[0]!.scope, "narrow");
    assert.deepEqual((records[0]!.summary?.["steps"] as { name: string }[]).map((s) => s.name), ["install", "narrow"]);
    assert.match(log, /### install\ninstalled\n+### narrow\nrelated a\.ts/);
  });

  it("refuses in policy a narrow command that does not name the changed files", async () => {
    await assert.rejects(narrowPolicy(`      run: "echo whole"\n      narrow: "echo related"`), /narrow/);
  });
});

describe("a check's own environment reaches it where it runs (KT-491)", () => {
  it("names to its exec the CI environment and the secrets it declares, for every step, and nothing else", async () => {
    const seen: (readonly string[] | undefined)[] = [];
    const exec: GateExec = async (_command, _cwd, _timeoutMs, env, _onOutput, _signal, names) => {
      seen.push(names);
      if (names?.includes("DATABASE_URL")) assert.equal(env["DATABASE_URL"], "postgres://svc-postgres:5432/app", "the value is pointed at the started service");
      return { exitCode: 0, output: "", timedOut: false };
    };
    const check = { run: "make lint\nmake test", steps: [{ name: "Lint", run: "make lint" }, { name: "Test", run: "make test" }], env: { DATABASE_URL: "postgres://localhost:5433/app", APP_ENV: "test" }, secrets: ["STRIPE_TEST_KEY"] };
    const pointAt = (e: NodeJS.ProcessEnv) => ({ ...e, DATABASE_URL: "postgres://svc-postgres:5432/app" });
    await runCheck(check, "/w", 10_000, { WORKER_ONLY: "x", STRIPE_TEST_KEY: "sk_test" }, exec, pointAt);
    assert.deepEqual(seen, [["DATABASE_URL", "APP_ENV", "STRIPE_TEST_KEY"], ["DATABASE_URL", "APP_ENV", "STRIPE_TEST_KEY"]], "never the worker's own variables");
    seen.length = 0;
    await runCheck({ run: "make test" }, "/w", 10_000, {}, exec);
    assert.deepEqual(seen, [[]], "a check with no environment of its own is given none");
  });
});

describe("a check never changes the change (KT-492)", () => {
  it("undoes what a check pass writes into the worktree, keeping what was there before and what git ignores", async () => {
    const repo = tempRepo("tera-undo-");
    const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    try {
      git("init", "-q");
      writeFileSync(join(repo, "app.py"), "x = 1\n");
      writeFileSync(join(repo, "old.py"), "y = 2\n");
      writeFileSync(join(repo, ".gitignore"), ".cache/\n");
      git("add", "-A");
      git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
      writeFileSync(join(repo, "mine.py"), "z = 3\n");
      // As acme-web-qa's job did: a JUnit report in the worktree, plus a rewritten file, a deleted one and a cache.
      const run = "echo '<testsuite/>' > test-results.xml && echo 'x = 9' > app.py && rm old.py && mkdir -p .cache && echo c > .cache/c";
      const policy = { ref: "refs/heads/main:agentic.config.yaml", commit: COMMIT, digest: POLICY_DIGEST, config: await loadConfigFromText(`project:\n  name: t\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:\n    unit:\n      run: "${run.replaceAll('"', '\\"')}"\n      report: { format: junit-xml, path: test-results.xml }\ncertify:\n  required_gates: [command.unit]\n`, REPO_ROOT) };
      const [r] = await runCommandGates({ store: newStore(repo), policy, worktree: repo, subject: { commit: COMMIT, tree: TREE, base: BASE }, runId: "r", unitId: "U", attemptNo: 1, timeoutMs: 10_000 });
      assert.equal(r!.outcome, "PASS");
      assert.ok(r!.artifacts?.some((a) => a.kind === "report"), "the report was read before it was removed");
      assert.equal(git("status", "--porcelain", "-uall").stdout.split("\n").filter((l) => !l.includes(".terafactory/")).join("\n").trim(), "?? mine.py", "only what was there before the check is left");
      assert.equal(readFileSync(join(repo, "app.py"), "utf8"), "x = 1\n");
      assert.ok(existsSync(join(repo, "old.py")) && !existsSync(join(repo, "test-results.xml")));
      assert.ok(existsSync(join(repo, ".cache/c")), "what git ignores (a cache) is left for the next run");
      assert.equal(newStore(repo).listForUnit("U").length, 1, "the evidence just recorded is never taken for a check's write");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
