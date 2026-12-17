// `terafactory doctor` — validate the consumer install + project
// profile + adapter availability + skill-framework installs + audit chain.
//
// Deterministic; does not invoke LLM. Used as an installation
// health-check (CI, post-init, troubleshooting).

import { testConnection } from "../services/connections.ts";
import { NO_AGENT_LINE } from "./next-steps.ts";
import { describeRunners, detectHoldoutRunners } from "../loop/holdout-runners.ts";
import { holdoutCommandsDeclared } from "../loop/inspection.ts";
import { candidateAgent } from "../routing/candidate.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { isAbsolute, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { agentReadiness } from "../harness/readiness.ts";
import { agentStatus } from "../services/settings.ts";

import { loadConfig, type LoadedConfig } from "../config/config-loader.ts";
import { terafactoryRoot } from "../adapters/loader.ts";
import { loadDotEnv } from "../config/dotenv.ts";
import { settingsManaged } from "../config/managed-settings.ts";
import { githubSignedIn } from "../services/gh-auth.ts";
import { GIT_HOST_ENV_REQS, TRACKER_ENV_REQS } from "../config/adapter-env.ts";
import { registeredFrameworks } from "../skills/index.ts";
import { verifyChain } from "../audit/chain-verifier.ts";
import { ADAPTER_TOOLS, adapterGateTool } from "../evidence/adapter-gate.ts";
import { COMMAND_GATE_PREFIX, missingTools, unreachableNeeds } from "../evidence/command-gate.ts";
import { noProjectChecks, toolsOf } from "../config/checks.ts";
import { agentsMdChecks } from "./agents-md-check.ts";
import { mapRepository, projectLanguages } from "../services/repo-survey.ts";
import { mergeAdvice, readMergeRules, type MergeRules } from "../services/merge-rules.ts";
import { EvidenceStore } from "../evidence/store.ts";
import { dockerAvailable } from "../runtime/runner/services.ts";
import { unitBranch } from "../loop/orchestrator.ts";
import { isStandardWorkCopy, loadWorkflow, STANDARD_WORK_TOKEN } from "../loop/workflow.ts";
import { STANDARD_WORK } from "../loop/standard-work.ts";

// `command -v` answers at once; 5s only guards against a hung shell.
const TOOL_PROBE_TIMEOUT_MS = 5_000;

export interface DoctorCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
  /** A finding about the project's instructions rather than its environment: reported, never a broken environment. */
  readonly advisory?: boolean;
}

export interface DoctorReport {
  readonly checks: readonly DoctorCheck[];
  readonly allOk: boolean;
  /** Every check that is not advisory passes: what Repair environment waits for. */
  readonly environmentOk: boolean;
}

export interface DoctorOptions {
  /**
   * On the hosted platform: GitHub is the organization's App
   * installation, not a token or a gh sign-in, and an agent is ready when
   * its credential is saved in Connections, not signed in on the server.
   */
  readonly hosted?: boolean;
  /** Prove the tracker's and git host's credentials with one read-only call each; off in tests and where nothing may call out. */
  readonly live?: boolean;
}

export async function runDoctor(consumerRoot: string, opts: DoctorOptions = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const factoryRoot = terafactoryRoot();

  // 1. agentic.config.yaml exists.
  // A platform project keeps its configuration in the platform's settings, not in the repository (ADR-090).
  const configPath = join(consumerRoot, "agentic.config.yaml");
  const configExists = existsSync(configPath) || settingsManaged(consumerRoot);
  checks.push({
    name: "agentic.config.yaml exists",
    ok: configExists,
    ...(configExists ? {} : { detail: "This repository is not set up. Run `terafactory` in it to set it up in the browser, or `terafactory install`." }),
  });

  // 2. Schema validation passes.
  let loaded: LoadedConfig | undefined;
  if (configExists) {
    try {
      loaded = await loadConfig(consumerRoot, factoryRoot);
      checks.push({ name: "agentic.config.yaml passes schema validation", ok: true });
    } catch (err) {
      checks.push({
        name: "agentic.config.yaml passes schema validation",
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 3. AGENTS.md exists, and tells the builder nothing the loop contradicts.
  checks.push({
    name: "AGENTS.md exists",
    ok: existsSync(join(consumerRoot, "AGENTS.md")),
    ...(existsSync(join(consumerRoot, "AGENTS.md")) ? {} : { detail: "Run `terafactory install` to write it; agents read it before every ticket." }),
  });
  checks.push(...agentsMdChecks(consumerRoot));
  if (loaded) checks.push(...languagesChecks(consumerRoot, loaded.project.languages));

  // 4–5. The learn step writes AGENTS.memory.md and the first run creates .terafactory/; absent before that is fine.
  const hasMemory = existsSync(join(consumerRoot, "AGENTS.memory.md"));
  checks.push({
    name: "AGENTS.memory.md exists",
    ok: true,
    ...(hasMemory ? {} : { detail: "Not yet — the first run's learn step creates it." }),
  });
  const teraDir = join(consumerRoot, ".terafactory");
  checks.push({
    name: ".terafactory/ runtime directory exists",
    ok: true,
    ...(existsSync(teraDir) ? {} : { detail: "Not yet — the first run creates it." }),
  });

  // 6. Adapter scripts exist for declared impls.
  if (loaded) {
    for (const [category, impl] of [
      ["tracker", loaded.project.tracker],
      ["git", loaded.project.git_host],
      ["deploy", loaded.project.deploy],
      ["observability", loaded.project.observability],
      ["secrets", loaded.project.secrets],
      ["notify", loaded.project.notify],
    ] as const) {
      const path = join(factoryRoot, "factory", "adapters", category, `${impl}.sh`);
      const exists = existsSync(path);
      checks.push({
        name: `adapter: ${category}=${impl}`,
        ok: exists,
        ...(exists ? {} : { detail: `No adapter script at ${path}: this choice is not supported in this version. The supported choices are in the README's adapter table.` }),
      });
    }
  }

  // 7. Quality-gate binary tools — checked only when the corresponding
  // adapter is configured (not none). Missing tools are install-guidance
  // warnings, not hard failures for existing consumers upgrading in-place.
  if (loaded) {
    // ProjectProfile is typed for core fields; new adapter categories land
    // in extra config keys read via the YAML loader but not yet typed.
    const proj = loaded.project as unknown as Record<string, Record<string, string> | undefined>;
    const sec = proj["security"];
    const perf = proj["perf"];
    const db = proj["db"];
    const container = proj["container"];

    const toolChecks: Array<{ tool: string; condition: boolean; install: string }> = [
      {
        tool: "opengrep",
        condition: sec !== undefined && sec["sast"] === "terafactory",
        install: "the server image carries it  OR  https://github.com/opengrep/opengrep/releases",
      },
      {
        tool: "semgrep",
        condition: sec !== undefined && sec["sast"] === "semgrep",
        install: "pip install semgrep (runs on the client's own Semgrep account)",
      },
      {
        tool: "snyk",
        condition: sec !== undefined && (sec["sast"] === "snyk" || sec["deps"] === "snyk"),
        install: "the server image carries it  OR  https://github.com/snyk/cli/releases",
      },
      {
        tool: "sonar-scanner",
        condition: sec !== undefined && sec["sast"] === "sonar",
        install: "the server image carries it  OR  https://docs.sonarsource.com/sonarqube-server/analyzing-source-code/scanners/sonarscanner",
      },
      {
        tool: "gitleaks",
        condition: sec !== undefined && sec["secrets"] === "gitleaks",
        install: "the server image carries it  OR  https://github.com/gitleaks/gitleaks/releases",
      },
      {
        tool: "trivy",
        condition: sec !== undefined && sec["deps"] === "trivy",
        install: "brew install trivy  OR  https://aquasecurity.github.io/trivy/latest/getting-started/installation",
      },
      {
        tool: "k6",
        condition: perf?.["provider"] === "k6",
        install: "brew install k6  OR  https://k6.io/docs/get-started/installation",
      },
      {
        tool: "atlas",
        condition: db?.["provider"] === "atlas",
        install: "brew install ariga/tap/atlas  OR  https://atlasgo.io/getting-started#installation",
      },
      {
        tool: "syft",
        condition: container?.["provider"] === "docker",
        install: "brew install syft  OR  https://github.com/anchore/syft/releases",
      },
      {
        tool: "cosign",
        condition: container?.["provider"] === "docker",
        install: "brew install cosign  OR  https://docs.sigstore.dev/cosign/system_config/installation",
      },
      {
        tool: "docker",
        condition: container?.["provider"] === "docker",
        install: "https://docs.docker.com/get-docker/",
      },
    ];

    for (const { tool, condition, install } of toolChecks) {
      if (!condition) continue;
      const result = spawnSync(tool, ["--version"], { encoding: "utf8", timeout: 3000 });
      // error is set (ENOENT) when the binary doesn't exist; status is null when spawn failed
      const found = result.error === undefined && result.status !== null;
      checks.push({
        name: `quality-gate tool: ${tool}`,
        ok: found,
        ...(found ? {} : { detail: `Not found. Install: ${install}` }),
      });
    }
  }

  // 8. Adapter env-var presence — verify credentials are set for every
  // configured adapter. Reads .env from the consumer root first so the
  // user can run doctor without sourcing .env in their shell. Shell env
  // overrides file values (same precedence as the loader).
  if (loaded) {
    const dotEnvVars = loadDotEnv(consumerRoot, process.env["TERA_TARGET_ENV"]);
    // Shell env wins; .env provides defaults for vars not already in shell.
    const effectiveEnv: Record<string, string | undefined> = { ...dotEnvVars, ...process.env };

    // Collect required vars, deduplicating across adapters (e.g. GH_TOKEN
    // is needed for both tracker=github and git_host=github).
    const required = new Map<string, { readonly hint: string; readonly orGhSignIn: boolean }>();

    for (const req of [...(TRACKER_ENV_REQS[loaded.project.tracker] ?? []), ...(GIT_HOST_ENV_REQS[loaded.project.git_host] ?? [])]) {
      if (!req.optional && !required.has(req.var)) required.set(req.var, { hint: req.hint, orGhSignIn: req.orGhSignIn === true });
    }

    for (const [varName, req] of required) {
      const set = (effectiveEnv[varName] ?? "").length > 0;
      // A GitHub token is not needed when gh is signed in: the adapters use its sign-in, as setup and Connections accept.
      const viaApp = opts.hosted === true && req.orGhSignIn && (effectiveEnv["GITHUB_APP_INSTALLATION_ID"] ?? "") !== "";
      const present = set || viaApp || (req.orGhSignIn && githubSignedIn(effectiveEnv as NodeJS.ProcessEnv));
      checks.push({
        name: `env: ${varName}`,
        ok: present,
        ...(present
          ? {}
          : { detail: `Not set. ${req.hint}. Add to .env or export ${varName}=...${req.orGhSignIn ? ", or sign in with gh auth login" : ""}` }),
      });
    }
  }

  // 8a. A token that is set but wrong or under-scoped passes the check above and fails at the first ticket: prove it now.
  if (loaded && opts.live === true && !checks.some((c) => !c.ok && c.name.startsWith("env: "))) {
    const targets = [
      ...(loaded.project.tracker !== "none" && loaded.project.tracker !== "custom" ? [{ category: "tracker" as const, impl: loaded.project.tracker }] : []),
      ...(loaded.project.git_host !== "none" ? [{ category: "git_host" as const, impl: loaded.project.git_host }] : []),
    ];
    for (const t of targets) {
      const r = await testConnection(consumerRoot, { category: t.category, impl: t.impl, settings: { tracker_key: loaded.project.tracker_key, default_base: loaded.project.default_base } })
        .catch((err: unknown) => ({ ok: false, detail: err instanceof Error ? err.message : String(err) }));
      checks.push({ name: `${t.category === "tracker" ? "tracker" : "git host"} accepts the credentials (${t.impl})`, ok: r.ok, ...(r.ok ? { detail: r.detail } : { detail: `${r.detail}. Fix the value under Connections or in .env; docs/credentials.md lists what it must be allowed to do.` }) });
    }
  }

  // 8b. tracker_key sanity — when tracker=jira or tracker=linear, the key
  // must be a short uppercase code, not empty and not the full project name.
  if (loaded && (loaded.project.tracker === "jira" || loaded.project.tracker === "linear")) {
    const key = loaded.project.tracker_key ?? "";
    const isBlank = key.trim().length === 0;
    const isUnknown = key === "unknown";
    const matchesProjectName = key === loaded.project.name;
    const looksLikeFullName = /[\s\-_a-z]/.test(key); // contains spaces, hyphens, underscores, or lowercase
    const bad = isBlank || isUnknown || matchesProjectName || looksLikeFullName;
    checks.push({
      name: `tracker_key set for ${loaded.project.tracker}`,
      ok: !bad,
      ...(bad
        ? {
            detail:
              `tracker_key is "${key || "(empty)"}" — this must be the short uppercase project key ` +
              `used in ${loaded.project.tracker} API calls (e.g. "ENG", "APP", "PROJ"). ` +
              `Set tracker_key in agentic.config.yaml. Without it, tera_tracker_create_issue will fail.`,
          }
        : {}),
    });
  }

  // 9. Skill-framework installs (per ADR-032). Each declared framework
  // must have a registered installer and an existing install_path.
  if (loaded) {
    const known = new Set(registeredFrameworks());
    for (const [framework, fwConfig] of Object.entries(loaded.skills)) {
      if (!known.has(framework)) {
        checks.push({
          name: `skill framework: ${framework}`,
          ok: false,
          detail: `no installer registered (known: ${[...known].join(", ")})`,
        });
        continue;
      }
      const path = isAbsolute(fwConfig.install_path)
        ? fwConfig.install_path
        : resolve(consumerRoot, fwConfig.install_path);
      const installed = existsSync(path);
      checks.push({
        name: `skill framework: ${framework}@${fwConfig.version}`,
        ok: installed,
        ...(installed ? {} : { detail: `install_path missing — run \`terafactory install\` to materialize ${path}` }),
      });
    }
  }

  // 9a. The agents the policy runs: installed and signed in, as the vendors' own CLIs report it (rehearsal 4; the same check Settings shows).
  if (loaded) {
    const agents = new Set([
      ...(loaded.factory.harness === "auto" ? loaded.routing.candidates.map(candidateAgent) : [loaded.factory.harness]),
      ...loaded.factory.stations.map((st) => st.harness),
    ].filter((a) => a !== "none" && a !== "auto"));
    for (const agent of [...agents].sort()) {
      const r = opts.hosted ? agentStatus(consumerRoot, agent) : agentReadiness(agent);
      checks.push({ name: `agent ${agent}${r.version ? ` (${r.version})` : ""}`, ok: r.ready, ...(r.ready ? (r.runs_on ? { detail: `runs on ${r.runs_on}` } : {}) : { detail: r.fix ?? "not ready" }) });
    }
    if (agents.size === 0) checks.push({ name: "agent: none chosen", ok: true, advisory: true, detail: `warning: ${NO_AGENT_LINE}` });
  }

  // 9a'. A project that requires no check of its own is certified on the inspector's tests and the integrity check alone.
  const noChecks = loaded ? noProjectChecks(loaded) : null;
  if (noChecks) checks.push({ name: "project checks: none required", ok: true, advisory: true, detail: `warning: ${noChecks.line} To fix: ${noChecks.fix}` });

  // 9b. Tools the required adapter gates run: a missing one leaves its gate NOT_RUN.
  if (loaded) {
    for (const gateId of loaded.certify.required_gates) {
      const gate = adapterGateTool(loaded, gateId);
      if (!gate) continue;
      if (gate.kind === "service") {
        checks.push({ name: `gate ${gateId}`, ok: true, detail: "tests a running service; NOT_RUN on a unit's commit, runs after deploy" });
      } else if (gate.impl === "none") {
        checks.push({ name: `gate ${gateId}`, ok: false, detail: "required, but no implementation is selected in agentic.config.yaml; the gate is NOT_RUN and on_not_run decides" });
      } else {
        const tool = ADAPTER_TOOLS[gate.impl] ?? gate.impl;
        const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8", timeout: TOOL_PROBE_TIMEOUT_MS }).status === 0;
        checks.push({ name: `gate ${gateId} (${gate.impl})`, ok: found, ...(found ? {} : { detail: `${tool} is not on PATH; install ${gate.impl} or the gate is NOT_RUN (tool_missing)` }) });
      }
    }
  }

  // 9c. Services the required checks need: one that does not answer halts the unit as environment_unavailable.
  if (loaded) {
    for (const gateId of loaded.certify.required_gates.filter((g) => g.startsWith(COMMAND_GATE_PREFIX))) {
      const name = gateId.slice(COMMAND_GATE_PREFIX.length);
      const needs = Object.hasOwn(loaded.project.commands, name) ? loaded.project.commands[name]!.needs ?? [] : [];
      const down = await unreachableNeeds(needs, consumerRoot, process.env);
      // A need that names its CI image is started for the check when Docker is here (AC2).
      const canStart = down.some((n) => n.image) && dockerAvailable();
      for (const need of needs) {
        const up = !down.includes(need);
        const started = !up && need.image !== undefined && canStart;
        const detail = up ? {} : started ? { detail: `not running now; terafactory starts ${need.image} for the check` }
          : { detail: need.image ? `not reachable, and no Docker daemon answers to start ${need.image}: start Docker or ${need.name}, then press Repair environment on a halted unit` : `not reachable: start ${need.name} (the check's CI runs it as a service), then press Repair environment on a halted unit` };
        checks.push({ name: `${gateId} needs ${need.name} at ${need.host}:${need.port}`, ok: up || started, ...detail });
      }
      // The programs the check runs, installed on this machine (AC3); in a checks container its image provides them (R2).
      const run = Object.hasOwn(loaded.project.commands, name) ? loaded.project.commands[name]!.run : "";
      const missing = loaded.runner.checks_container ? [] : await missingTools(toolsOf(run), consumerRoot, process.env);
      if (missing.length > 0) checks.push({ name: `${gateId} runs ${missing.join(", ")}`, ok: false, detail: `not installed on this machine: install ${missing.join(", ")} (the check's CI installs ${missing.length === 1 ? "it" : "them"} in its setup steps), then press Repair environment on a halted unit` });
    }
  }

  // 9d. Checks in a container (R2): Docker must answer; a service on this machine's loopback is out of the container's reach.
  if (loaded?.runner.checks_container) {
    const up = dockerAvailable();
    checks.push({ name: `checks run in ${loaded.runner.checks_container.image.split("@")[0]}`, ok: up, ...(up ? {} : { detail: "no Docker daemon answers: start Docker, then press Repair environment on a halted unit" }) });
    const needing = Object.entries(loaded.project.commands).filter(([, c]) => (c.needs ?? []).length > 0).map(([n]) => n);
    if (needing.length > 0) checks.push({ name: "services for checks in a container", ok: false, detail: `${needing.map((n) => `command.${n}`).join(", ")} ${needing.length === 1 ? "needs" : "need"} services, which a checks container cannot reach; run those checks here (turn off runner.checks_container)` });
  }

  // 9e. How criteria are proven (ADR-070, ADR-071): who proves them, and whether a check can prove a test it names.
  if (loaded) checks.push(...criteriaProofChecks(consumerRoot, loaded));
  if (loaded) checks.push(...mergeOwnerChecks(consumerRoot, loaded.project.git_host, loaded.factory.auto_merge));
  // The branch's own rules against the merging switch; only GitHub is asked.
  if (loaded && loaded.project.git_host === "github") checks.push(...mergeRulesChecks(await readMergeRules({ consumerRoot, branch: loaded.project.default_base, gitHost: "github", terafactoryRoot: factoryRoot }), loaded.factory.auto_merge));
  checks.push(...standardWorkChecks(consumerRoot));

  // 10. Audit chain integrity — walks .terafactory/runtime/halt-log/
  // and validates the hash chain. Per factory/guardrails.md §5.
  const auditResult = verifyChain(consumerRoot);
  if (auditResult.status === "no-chain") {
    checks.push({
      name: "audit chain integrity",
      ok: true,
      detail: "No halt-log entries yet; chain starts on first HALT.",
    });
  } else if (auditResult.status === "ok") {
    checks.push({
      name: "audit chain integrity",
      ok: true,
      detail: `${auditResult.entriesChecked} entries chained correctly; tip ${auditResult.chainTipHash?.slice(0, 12) ?? "?"}…`,
    });
  } else {
    const detail = auditResult.breaks
      .slice(0, 3)
      .map((b) => `${b.file}: ${b.status}`)
      .join("; ");
    checks.push({
      name: "audit chain integrity",
      ok: false,
      detail: `${auditResult.status} — ${detail}${auditResult.breaks.length > 3 ? ` (+${auditResult.breaks.length - 3} more)` : ""}`,
    });
  }

  return { checks, allOk: checks.every((c) => c.ok), environmentOk: checks.every((c) => c.ok || c.advisory === true) };
}

/**
 * Who proves acceptance criteria, and whether each required check can prove
 * a test a criterion names: with no inspector, criteria are proven by the
 * builder's named tests, which a check can judge only from a per-test
 * report; `criteria_proof: independent` with no inspector proves nothing.
 */
export function criteriaProofChecks(consumerRoot: string, loaded: LoadedConfig): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const station = loaded.factory.stations.find((st) => st.role === "inspector");
  const inspector = station !== undefined;
  const budget = station?.budget ? ` (each inspection stops after ${station.budget.timeLimitMs / 60_000} minutes or ${station.budget.maxToolCalls} tool calls)` : "";
  if (loaded.certify.criteria_proof === "independent" && !inspector) {
    checks.push({ name: "criteria proof", ok: false, detail: "certify.criteria_proof is independent, but no inspector station is declared, so no must criterion can be proven: declare factory.stations.inspector, or set criteria_proof to named_test" });
  } else {
    checks.push({ name: "criteria proof", ok: true, detail: inspector ? `an independent inspector proves criteria with holdout tests and rules${budget}` : "no inspector: criteria are proven by the builder's own named tests (self-certified); declare factory.stations.inspector for independent proof" });
  // How each stack's holdout files run: as the policy declares, or as the base revision's manifests imply (ADR-083).
  if (inspector && !holdoutCommandsDeclared(loaded)) {
    try {
      const runners = detectHoldoutRunners(consumerRoot, loaded.project.default_base);
      const lines = describeRunners(runners);
      checks.push({ name: "holdout runners", ok: runners.length === 0 || runners.some((r) => r.command !== null), detail: lines.length > 0 ? lines.join("; ") : "no stack found: holdout files run with project.commands.test_unit when declared, else not at all until factory.stations.inspector.test_commands names a runner" });
    } catch {
      // No base revision to read yet (no commit, or no repository): the runners are read once there is one.
      checks.push({ name: "holdout runners", ok: true, detail: `nothing to read at ${loaded.project.default_base} yet; the runners are detected from it once it exists` });
    }
  }
  }
  const store = new EvidenceStore({ repoRoot: consumerRoot });
  const gates = loaded.certify.required_gates.filter((g) => g.startsWith(COMMAND_GATE_PREFIX) || Object.hasOwn(loaded.certify.ci_reports, g));
  const unreported: string[] = [];
  for (const gate of gates) {
    const name = gate.slice(COMMAND_GATE_PREFIX.length);
    const report = Object.hasOwn(loaded.certify.ci_reports, gate) ? loaded.certify.ci_reports[gate] : Object.hasOwn(loaded.project.commands, name) ? loaded.project.commands[name]!.report : undefined;
    if (!report) {
      unreported.push(gate);
      checks.push({ name: `${gate} test report`, ok: true, detail: `none declared, so ${gate} cannot prove a criterion that names one of its tests; declare project.commands.${name}.report { format: junit-xml | tap | json-test-reporter | go-test, path } if its runner writes one` });
      continue;
    }
    // The last run tells whether the check writes the report where it is declared.
    const tests = (store.latestForGate(gate)?.summary as { tests?: { status?: string } } | undefined)?.tests;
    const missing = tests?.status === "missing" || tests?.status === "unparseable";
    checks.push({
      name: `${gate} test report (${report.format})`,
      ok: !missing,
      ...(missing ? { detail: `its last run ${tests!.status === "missing" ? "wrote no report" : `wrote a report that is not ${report.format}`} at ${"path" in report ? report.path : `${report.artifact}/${report.file}`}: make the check write it there, or correct the path` } : tests ? {} : { detail: "not run yet" }),
    });
  }
  if (!inspector && gates.length > 0 && unreported.length === gates.length) {
    checks.push({ name: "a check that can prove a criterion", ok: false, detail: "no required check writes a per-test report and no inspector is declared, so no criterion that names a test can be proven: declare a check's report, or an inspector" });
  }
  return checks;
}

// Where a GitHub repository declares the automation that can merge pull requests.
const WORKFLOWS_DIR = join(".github", "workflows");
// A job step that merges a pull request: the gh CLI, or a published auto-merge action.
const MERGES_RUN = /\bgh\s+pr\s+merge\b/;
const MERGES_USES = /auto-?merge/i;
// The factory's ticket branches (unitBranch): a job that skips them leaves their merge to the factory.
const FACTORY_BRANCH = unitBranch("X").replace(/[^/]+$/, "");

/**
 * Whether `project.languages` says what the repository's manifests show
 *: setup writes them from the survey, and a hand-kept config can
 * drift. Advisory: a wrong language misleads a reader, not the loop.
 */
export function languagesChecks(consumerRoot: string, declared: readonly string[]): DoctorCheck[] {
  const found = projectLanguages(mapRepository(consumerRoot));
  if (found.length === 0) return [];
  const missing = found.filter((l) => !declared.includes(l));
  const extra = declared.filter((l) => !found.includes(l) && l !== "other");
  if (missing.length === 0 && extra.length === 0) return [{ name: "project.languages match the repository", ok: true, detail: found.join(", ") }];
  return [{
    name: "project.languages match the repository",
    ok: true,
    advisory: true,
    detail: `agentic.config.yaml says ${declared.join(", ")}; the manifests show ${found.join(", ")}${missing.length > 0 ? ` (missing: ${missing.join(", ")})` : ""}${extra.length > 0 ? ` (not found: ${extra.join(", ")})` : ""}. Set project.languages to what the repository is.`,
  }];
}

/**
 * Who merges the factory's pull requests: a workflow job that
 * merges pull requests and does not skip the factory's ticket branches can
 * merge a change the factory did not certify. A warning, never a failure:
 * branch protection may be unavailable, and the loop follows a merge outside
 * it and shows it as merged, not certified.
 */
export function mergeOwnerChecks(consumerRoot: string, gitHost: string, autoMerge: boolean): DoctorCheck[] {
  if (gitHost === "none") return [];
  const dir = join(consumerRoot, WORKFLOWS_DIR);
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort() : [];
  const merging: string[] = [];
  for (const file of files) {
    let doc: unknown;
    try {
      doc = parseYaml(readFileSync(join(dir, file), "utf8"));
    } catch {
      // A workflow that does not parse is the CI's own error; it merges nothing it can run.
      continue;
    }
    const jobs = ((doc ?? {}) as { jobs?: Record<string, { if?: unknown; steps?: { run?: unknown; uses?: unknown }[] }> }).jobs ?? {};
    for (const [name, job] of Object.entries(jobs)) {
      const merges = (job?.steps ?? []).some((st) => (typeof st?.run === "string" && MERGES_RUN.test(st.run)) || (typeof st?.uses === "string" && MERGES_USES.test(st.uses)));
      if (merges && !(typeof job.if === "string" && job.if.includes(FACTORY_BRANCH))) merging.push(`${WORKFLOWS_DIR}/${file} job ${name}`);
    }
  }
  const factory = autoMerge ? "the factory merges certified ones (factory.auto_merge)" : "a person merges certified ones (factory.auto_merge is off)";
  if (merging.length === 0) return [{ name: "who merges the factory's pull requests", ok: true, detail: `no workflow merges them: ${factory}` }];
  return [{
    name: "who merges the factory's pull requests",
    ok: true,
    detail: `warning: ${merging.join(", ")} merges pull requests, the factory's included, without waiting for terafactory/certify, so it can merge a change the factory did not certify. Skip the factory's ticket branches in its if: (e.g. !startsWith(github.head_ref, '${FACTORY_BRANCH}')) and let ${autoMerge ? "the factory merge certified ones" : "factory.auto_merge: true merge certified ones"}. A merge that still happens is followed and shown as merged, not certified.`,
  }];
}

/**
 * Whether the default branch's rules let the factory merge: a
 * branch that needs a person's review refuses the factory's merge, which
 * then stops as git_error. A warning, so a person turns merging off or
 * relaxes the rule; rules that could not be read are said, never guessed.
 */
export function mergeRulesChecks(rules: MergeRules, autoMerge: boolean): DoctorCheck[] {
  const words = mergeAdvice(rules, autoMerge);
  const person = rules.required_reviews > 0 || rules.code_owner_reviews || rules.codeowners !== null;
  const name = `${rules.branch}'s merge rules and factory.auto_merge agree`;
  if (rules.protected === null) return [{ name, ok: true, detail: `not checked: ${words}` }];
  if (person && autoMerge) return [{ name, ok: true, advisory: true, detail: `warning: ${words}` }];
  return [{ name, ok: true, detail: words }];
}

/**
 * Whether the repository follows the standard work terafactory ships now
 *: a WORKFLOW.md body that is a copy of it, as `terafactory init`
 * used to write, freezes the version it was written with; one without
 * `{{ standard_work }}` replaces it. A warning or a note, never a failure:
 * the body is what the agent is given.
 */
export function standardWorkChecks(consumerRoot: string): DoctorCheck[] {
  const path = join(consumerRoot, "WORKFLOW.md");
  if (!existsSync(path)) return [];
  let body: string;
  try {
    body = loadWorkflow(path).promptTemplate;
  } catch {
    // A WORKFLOW.md that does not load is reported where it is loaded; there is no body to judge.
    return [];
  }
  const name = "standard work";
  const fix = "Put {{ standard_work }} in the body in place of the copy, keeping only what is particular to this repository: terafactory then gives every agent its current standard work.";
  if (body === "" || new RegExp(STANDARD_WORK_TOKEN.source).test(body)) return [{ name, ok: true, detail: "every agent gets terafactory's current standard work" }];
  if (isStandardWorkCopy(body)) {
    const current = body.trim() === STANDARD_WORK.trim();
    return [{ name, ok: true, detail: `warning: WORKFLOW.md's body is ${current ? "a copy of the current" : "an older copy of the"} standard work, so it ${current ? "will not follow later versions" : "misses what later versions added"}. ${fix}` }];
  }
  return [{ name, ok: true, detail: "WORKFLOW.md's body replaces terafactory's standard work; add {{ standard_work }} to it to give agents the standard work as well" }];
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  for (const check of report.checks) {
    const mark = check.ok ? "✓" : "✗";
    lines.push(`${mark} ${check.name}`);
    if (check.detail) lines.push(`    ${check.detail}`);
  }
  lines.push("");
  const failed = report.checks.filter((c) => !c.ok && c.advisory !== true);
  if (failed.length === 0) {
    lines.push("All checks passed.", "Next: terafactory floor, or terafactory run --once.");
  } else {
    lines.push(`${failed.length} check${failed.length === 1 ? "" : "s"} failed. First to fix: ${failed[0]!.name}${failed[0]!.detail ? ` — ${failed[0]!.detail.split("\n")[0]}` : ""}`, "Then run `terafactory doctor` again.");
  }
  return lines.join("\n") + "\n";
}
