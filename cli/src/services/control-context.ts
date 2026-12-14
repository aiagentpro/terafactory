// Where the closed action set reads the world from (design.md §8.5): the
// project's config, WORKFLOW.md, its tracker and doctor. Shared by the
// floor's action routes and the CLI's stop, recover and add commands.

import { mergeFirstChange } from "./first-change.ts";
import { extensions } from "../extension/registry.ts";
import { FACTORY_QUEUE_PATH, queuedIds } from "../loop/factory-queue.ts";
import { resolveContextProviders, type ContextProvider } from "../harness/context-providers.ts";
import { startProductPlan } from "./product-plan.ts";
import { describeSecrets, removeSecret, setSecret } from "./project-secrets.ts";
import { keptMergeRules, requireCertify } from "./merge-rules.ts";
import { githubAppSignIn } from "./github-sign-in.ts";
import { factoryAccount } from "./backlog.ts";
import { describeAgentCredentials, forgetAgentCredential, saveAgentCredential } from "./agent-credentials.ts";
import { candidateAgent } from "../routing/candidate.ts";
import { hostname, tmpdir } from "node:os";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { configPathFor, managedFilePath, settingsManaged } from "../config/managed-settings.ts";
import { spawn } from "node:child_process";
import { readLine } from "../loop/line.ts";
import { processAlive } from "../runtime/process-status.ts";
import { assertAuditChainsIntact, AuditChainBrokenError } from "../audit/event-chain.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { join } from "node:path";
import { loadConfig, type LoadedConfig } from "../config/config-loader.ts";
import { terafactoryRoot } from "../adapters/loader.ts";
import { loadWorkflow, type WorkflowDefinition } from "../loop/workflow.ts";
import { backlogStatesFrom, builderStation, harnessFor, policyDigestOf, trackerConfigFrom, trackerFor, unitBranch } from "../loop/orchestrator.ts";
import { baseAdvance } from "../loop/ci-baseline.ts";
import { draftCriteria, proofOffer, proofProblem, type CriteriaDraft, type DraftTicket } from "./criteria-draft.ts";
import type { SessionSandbox } from "../runtime/runner/runner.ts";
import { shippedSkillDir } from "../stations/skill.ts";
import { draftChecks } from "./checks-draft.ts";
import { floorBootstrap, type BootstrapQueue } from "./bootstrap-control.ts";
import type { TrackerTarget } from "../bootstrap/recommend.ts";
import { commitPolicy } from "./config-commit.ts";
import { baseRevision, draftNarrative, narrativeFromAnswer, writeNarrative } from "./narrative.ts";
import { findGuidance, hasNoCode, mapRepository } from "./repo-survey.ts";
import { askReadOnly, readOnlySession, type ReadOnlyAgent } from "./agent-draft.ts";
import { runDoctor } from "../cli/doctor.ts";
import type { FloorCompliance, FloorConnections, FloorControls, FloorSettings } from "../floor/server.ts";
import { answerDocument, confirmKeptDocument, describeCompliance, draftDocuments, editDocument, raiseMissing, saveSetup, startSetup, switchOff, turnOn, type ComplianceDeps } from "./compliance.ts";
import { agentReadinessHere, agentStatus, describeSettings, saveSettings, SETTINGS_AGENTS, SettingsError } from "./settings.ts";
import { agentCatalogs } from "./model-catalog.ts";
import { chooseAgentStep, readCredentials } from "../secrets/credential-store.ts";
import { describeConnections, discoverConnection, forgetSavedGithubToken, saveConnection, testConnection } from "./connections.ts";
import { initSigning, signingStatus } from "../certify/signing-setup.ts";
import type { FloorContext } from "../floor/floor-api.ts";
import { createHash } from "node:crypto";
import { verifyAgainstTrustedPolicy } from "../certify/verify.ts";
import { defaultBase } from "./config-commit.ts";
import type { Station } from "../config/stations.ts";
import { publishPolicy } from "./policy-publish.ts";
import { fileBaseFixNow, fileFixNow, type FileFixContext } from "./file-fix.ts";
import { giveBackNow } from "./give-back.ts";
import { describePeople, savePeople } from "./people.ts";
import { grantExceptionNow } from "../certify/exception.ts";
import { PolicyResolutionError, resolveTrustedPolicy } from "../certify/policy-ref.ts";
import { answerNow, clarifyNow } from "./clarify.ts";
import { ControlError } from "./control.ts";
import { proofCheck } from "../config/checks.ts";
import { awaitingApproval, awaitingSignOff, signControlNow, signedBy } from "./sign-control.ts";
import { approveDraftedCriteria } from "./approve-criteria.ts";

/**
 * The closed action set's view of the world (design.md §8.5). Config and
 * WORKFLOW.md are re-read on every check, so a policy changed while the
 * floor runs is seen by the next recovery. Undefined without WORKFLOW.md:
 * the floor still shows the line but offers no controls.
 */
/** The agent that drafts criteria: the builder's, or the first auto may choose; none when no agent is chosen. */
function draftingAgent(config: LoadedConfig): Station["harness"] | undefined {
  const first = config.routing.candidates[0];
  const agent = (config.factory.harness === "auto" ? (first ? candidateAgent(first) : undefined) : config.factory.harness) as Station["harness"] | undefined;
  return agent && agent !== "none" && agent !== "auto" ? agent : undefined;
}

/** The project's own skill folder when policy names one, else terafactory's `shipped` skill (ADR-073). */
function skillDir(consumerRoot: string, own: string | undefined, shipped: string): string {
  return own ? join(consumerRoot, own) : shippedSkillDir(shipped);
}


/**
 * The project's agent as it is now, in a session that may read but not
 * write (autonomy low, no commands); undefined when none is chosen. With
 * `box`, each session runs in a sandbox of its own, its agent
 * launched there through the runner, never on this host.
 */
export async function readOnlyAgent(consumerRoot: string, box?: SessionSandbox, /** Providers beyond the project's declared ones, such as an extension's graph (ADR-106). */ providers: readonly ContextProvider[] = []): Promise<ReadOnlyAgent | undefined> {
  const now = await loadConfig(consumerRoot, terafactoryRoot());
  const agent = draftingAgent(now);
  if (!agent) return undefined;
  const station = { ...builderStation(now), harness: agent, autonomy: "low" as const, allowed_commands: [] };
  const workflow = loadWorkflow(managedFilePath(consumerRoot, "WORKFLOW.md"));
  const given = [...resolveContextProviders(now.context.providers).available, ...providers];
  return readOnlySession((live) => harnessFor(now, workflow, consumerRoot, live, station, given), agent, now.project.default_base, box);
}

/**
 * Drafts `ticket`'s criteria with the project's agent and policy as they are
 * now: read-only, in `box` when given, each session's
 * cost told to `onCost`.
 */
export async function draftTicketCriteria(consumerRoot: string, ticket: DraftTicket, opts: { readonly box?: SessionSandbox; readonly onCost?: (usd: number) => void } = {}): Promise<CriteriaDraft> {
  const agent = await readOnlyAgent(consumerRoot, opts.box);
  if (!agent) return { ok: false, detail: `no agent is chosen; ${chooseAgentStep(consumerRoot)}` };
  const policy = await loadConfig(consumerRoot, terafactoryRoot());
  return draftCriteria(consumerRoot, ticket, {
    ...agent, ...proofOffer(policy), skill: skillDir(consumerRoot, policy.factory.criteria_skill, "criteria-drafting"), mergedBy: policy.factory.auto_merge ? "factory" : "person",
    ...(opts.onCost ? { onCost: opts.onCost } : {}),
  });
}

/** WORKFLOW.md re-read when it changes; what was last read when it is gone or mid-edit. */
function workflowReader(path: string, first: WorkflowDefinition): () => WorkflowDefinition {
  let seen = statOf(path);
  let cached = first;
  return () => {
    const now = statOf(path);
    if (now === null || now === seen) return cached;
    try {
      cached = loadWorkflow(path);
      seen = now;
    } catch (err) {
      process.stderr.write(`${JSON.stringify({ event: "floor.workflow_unreadable", failure_mode: "workflow.invalid", detail: err instanceof Error ? err.message : String(err) })}\n`);
    }
    return cached;
  };
}

function statOf(path: string): string | null {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

export function floorControls(consumerRoot: string, config: LoadedConfig): FloorControls | undefined {
  const workflowPath = managedFilePath(consumerRoot, "WORKFLOW.md");
  if (!existsSync(workflowPath)) return undefined;
  const workflow = loadWorkflow(workflowPath);
  const liveWorkflow = workflowReader(workflowPath, workflow);
  const fresh = async (): Promise<LoadedConfig> => loadConfig(consumerRoot, terafactoryRoot());
  const trustedNow = async () => resolveTrustedPolicy({ repoRoot: consumerRoot, localBaseBranch: (await fresh()).project.default_base, terafactoryRoot: terafactoryRoot() });
  const kind = config.project.tracker === "none" ? "kanban" : config.project.tracker;
  const kanbanPath = typeof workflow.config.tracker?.["path"] === "string" ? (workflow.config.tracker["path"] as string) : "kanban.md";
  const kanban = existsSync(join(consumerRoot, kanbanPath)) ? readFileSync(join(consumerRoot, kanbanPath), "utf8") : "";
  const keyPrefix = /\[([A-Z][A-Z0-9]*)-\d+\]/.exec(kanban)?.[1] ?? (config.project.tracker_key ?? config.project.name).toUpperCase().replace(/[^A-Z0-9]/g, "");
  // The project's tracker, branch and checks as they are now, for filing a fix.
  const fixContext = async (): Promise<FileFixContext> => {
    const now = await fresh();
    const wf = loadWorkflow(workflowPath);
    const tracker = {
      kind, kanbanPath, activeState: trackerConfigFrom(wf).active_states[0] ?? "Ready", keyPrefix, backlogStates: backlogStatesFrom(wf),
      ...(factoryAccount(now) ? { assignee: factoryAccount(now)! } : {}), ...(now.project.tracker_key ? { projectKey: now.project.tracker_key } : {}),
    };
    const checkCommand = (gate: string): string | null => {
      const name = gate.startsWith("command.") ? gate.slice("command.".length) : null;
      return name !== null && Object.hasOwn(now.project.commands, name) ? now.project.commands[name]!.run : null;
    };
    return { tracker, defaultBranch: now.project.default_base, gitHost: now.project.git_host, policyDigest: policyDigestOf(now), checkCommand };
  };
  const liveTracker = () => {
    const wf = liveWorkflow();
    return {
      kind, kanbanPath, activeState: trackerConfigFrom(wf).active_states[0] ?? "Ready", keyPrefix, backlogStates: backlogStatesFrom(wf), terminalStates: trackerConfigFrom(wf).terminal_states,
      ...(factoryAccount(config) ? { assignee: factoryAccount(config)! } : {}), ...(config.project.tracker_key ? { projectKey: config.project.tracker_key } : {}),
    };
  };
  // A unit from the factory's own queue is written back to the queue, never to the project's tracker (ADR-104 §2).
  const trackerOf = <T extends { kind: string; kanbanPath: string }>(unitId: string, t: T): T => (queuedIds(consumerRoot).has(unitId) ? { ...t, kind: "kanban", kanbanPath: FACTORY_QUEUE_PATH } : t);
  return {
    startLine: () => startLine(consumerRoot),
    endLine: () => endLine(consumerRoot),
    restartLine: () => restartLine(consumerRoot),
    // File a fix for a red default branch (D1), with the project's tracker, branch and checks as they are now.
    fileFix: async (who, unitId) => fileFixNow(consumerRoot, who, unitId, await fixContext()),
    // Add what the agent needs to know to the ticket, from the floor.
    clarify: async (who, unitId, text) => clarifyNow(consumerRoot, who, unitId, text, trackerOf(unitId, (await fixContext()).tracker)),
    // Answer the questions a builder stopped with; the unit is planned again with the answer.
    answer: async (who, unitId, text) => answerNow(consumerRoot, who, unitId, text, trackerOf(unitId, (await fixContext()).tracker)),
    // A baseline exception under the trusted policy: its digest binds it, and it says whether two people must grant it.
    // A new product's description, planned once into the team's backlog by the project's agent (FR-GREEN-02).
    describeProduct: async (_who, description, confirmed, requested) => {
      const now = await fresh();
      // A project that already has code plans stories on it, with no walking skeleton (ADR-111).
      return startProductPlan(consumerRoot, { product: now.project.name, description, ...(now.project.stack ? { stack: now.project.stack } : {}), activeState: liveTracker().activeState, ...(confirmed ? { confirmed: true } : {}), ...(hasNoCode(consumerRoot) ? {} : { existing: true }), ...(requested ? { requested } : {}) });
    },
    // A conversation's turn (ADR-111), answered read-only on this host; on the platform a worker's draft slot answers it instead.
    askAgent: async (key, prompt) => {
      const agent = await readOnlyAgent(consumerRoot);
      if (!agent) return { ok: false, detail: `no agent is chosen; ${chooseAgentStep(consumerRoot)}` };
      let usd = 0;
      const asked = await askReadOnly(consumerRoot, key, "answer in the conversation", prompt, agent, (c) => (usd += c));
      return asked.ok ? { ok: true, answer: asked.answer, cost_usd: usd } : asked;
    },
    ...(extensions.setup()?.controls?.({ consumerRoot, liveTracker }) ?? {}),
    signControl: async (who, unitId, ruleId, note) => {
      const signed = signControlNow(consumerRoot, who, unitId, ruleId, (await trustedNow()).config.packs, note);
      return { role: signed.attestation.role, outcome: signed.outcome };
    },
    // Criteria the inspector drafted, approved by a person so they decide the change.
    approveCriteria: async (who, unitId) => approveDraftedCriteria(consumerRoot, who, unitId),
    // Which held units wait for which sign-off roles, under the packs of the trusted policy, as signing reads them.
    awaitingSignOff: async () => awaitingSignOff(consumerRoot, (await trustedNow()).config.packs),
    awaitingApproval: async () => awaitingApproval(consumerRoot, (await trustedNow()).config.packs),
    // The units a person signed, from their intact attestations, so they can read what they attested.
    signedBy: async (whoId) => signedBy(consumerRoot, whoId),
    grantException: async (who, unitId) => {
      const now = await fresh();
      const trusted = await resolveTrustedPolicy({ repoRoot: consumerRoot, localBaseBranch: now.project.default_base, terafactoryRoot: terafactoryRoot() });
      const granted = grantExceptionNow(consumerRoot, who, unitId, {
        defaultBranch: now.project.default_base, policyDigest: trusted.digest,
        twoPerson: trusted.config.certify.exceptions.two_person, freshnessTtlS: trusted.config.certify.freshness_ttl_s,
      });
      return { gate: granted.gate_id, fix: granted.fix, effective: granted.effective };
    },
    // A project's first change, held because no check existed yet, merged by a person where there is no pull request (ADR-110).
    mergeFirstChange: async (who, unitId) => {
      const now = await fresh();
      return mergeFirstChange(consumerRoot, who, unitId, { gitHost: now.project.git_host, defaultBase: now.project.default_base, tracker: trackerOf(unitId, liveTracker()) });
    },
    // End a unit that should not be built and return its ticket where work waits.
    giveBack: async (who, unitId, reason) => {
      const ctx = await fixContext();
      return giveBackNow(consumerRoot, who, unitId, reason, { tracker: trackerOf(unitId, ctx.tracker), gitHost: ctx.gitHost });
    },
    // Before any ticket ran into it: a required check setup found failing on the default branch (R1).
    fileBaseFix: async (who, gate) => {
      const ctx = await fixContext();
      if (!(await fresh()).certify.required_gates.includes(gate)) throw new ControlError(`${gate} is not a required check`, "control.not_baseline_failing");
      return fileBaseFixNow(consumerRoot, who, gate, ctx);
    },
    policyDigest: policyDigestOf(config),
    proofCheck: async () => proofCheck(await fresh()),
    // The policy as it is now: the agent and checks chosen since the floor started.
    ...(draftingAgent(config) ? { draftCriteria: async (ticket) => draftTicketCriteria(consumerRoot, ticket) } : {}),
    criteriaProblems: async (criteria) => {
      const offer = proofOffer(await fresh());
      return criteria.flatMap((c, i) => {
        const problem = proofProblem(`Criterion ${i + 1}`, c.check, c.test, offer);
        return problem ? [problem] : [];
      });
    },
    // WORKFLOW.md's tracker states as they are now: a state renamed there shows on the floor without a restart.
    get tracker() {
      return liveTracker();
    },
    deps: {
      currentPolicyDigest: async () => policyDigestOf(await fresh()),
      // An unreadable trusted policy is no change to recover on: the refusal stands, and why is logged.
      currentCertifyPolicyDigest: async () => {
        try {
          return (await trustedNow()).digest;
        } catch (err) {
          if (!(err instanceof PolicyResolutionError)) throw err;
          process.stderr.write(`${JSON.stringify({ event: "recover.policy_unreadable", failure_mode: err.failure_mode, ref: err.ref ?? null, detail: err.message })}\n`);
          return null;
        }
      },
      currentTicket: async (sourceKey) => {
        const wf = loadWorkflow(workflowPath);
        const identifier = sourceKey.split(":").slice(2).join(":");
        const issues = await trackerFor(await fresh(), wf, consumerRoot).adapter.fetchIssuesByStates(trackerConfigFrom(wf).active_states);
        return issues.find((i) => i.identifier === identifier) ?? null;
      },
      // Advisories (AGENTS.md wording) do not hold a repair; on the platform, GitHub and agents are judged as it provides them.
      environmentHealthy: async () => (await runDoctor(consumerRoot, { hosted: (process.env["TERA_PLATFORM_DATA"] ?? "") !== "" })).environmentOk,
      baseAdvance: async (unitId, gate) => {
        const now = await fresh();
        return baseAdvance({ repoRoot: consumerRoot, gitHost: now.project.git_host, defaultBase: now.project.default_base, branch: unitBranch(unitId), gate });
      },
    },
  };
}

/**
 * The project facts the floor's shell and policy view read (design.md
 * §13.7): name, default branch, trackers, the WORKFLOW.md digest and the
 * factory policy, each re-read on every call so an edit shows on the next
 * request.
 */
export function floorContext(consumerRoot: string, config: LoadedConfig): FloorContext {
  const workflowPath = managedFilePath(consumerRoot, "WORKFLOW.md");
  return {
    project: { name: config.project.name, defaultBranch: config.project.default_base, trackers: [config.project.tracker === "none" ? "kanban.md" : config.project.tracker] },
    workflowDigest: () => (existsSync(workflowPath) ? `sha256:${createHash("sha256").update(readFileSync(workflowPath)).digest("hex")}` : null),
    policy: async () => {
      const now = await loadConfig(consumerRoot, terafactoryRoot());
      return { digest: policyDigestOf(now), document: now.factory as unknown as Record<string, unknown> };
    },
    routing: async () => {
      const now = await loadConfig(consumerRoot, terafactoryRoot());
      return { auto: now.factory.harness === "auto", policy: now.routing };
    },
    verifyCertificate: async (certificate) => {
      try {
        return await verifyAgainstTrustedPolicy(consumerRoot, certificate, undefined, defaultBase(consumerRoot));
      } catch {
        // No trusted policy ref to read the keyring from (no git history yet): the signature cannot be checked here.
        return { valid: false, part: "certificate", reason: "verifier_unavailable" };
      }
    },
  };
}

/**
 * The Connections page's reads and writes, each re-reading the
 * project's config so a saved connection is what the next call sees.
 * `agentSpend`: the organization's spend this month on the platform.
 */
export function floorConnections(consumerRoot: string, agentSpend?: () => Promise<ReadonlyMap<string, number>>): FloorConnections {
  const fresh = async (): Promise<LoadedConfig> => loadConfig(consumerRoot, terafactoryRoot());
  return {
    describe: async () => {
      const config = await fresh();
      // A server acting as a GitHub App shows the App, not a person's sign-in.
      const app = await githubAppSignIn(consumerRoot);
      return { ...describeConnections(consumerRoot, config, app ? { githubSignIn: () => app } : {}), signing: signingStatus(consumerRoot, config.signing.provider, config.signing.keyring), agents: describeAgentCredentials(consumerRoot, new Date(), process.env, await agentSpend?.()) };
    },
    test: (input) => testConnection(consumerRoot, input),
    discover: (input) => discoverConnection(consumerRoot, input),
    // A policy commit reaches the branch the certifier trusts.
    save: async (input, who) => {
      const saved = saveConnection(consumerRoot, input, who);
      return saved.committed ? { ...saved, published: await publishPolicy(consumerRoot, `connect ${input.impl} as the ${input.category === "tracker" ? "tracker" : "git host"}`, who) } : saved;
    },
    initSigning: async (who) => {
      const config = await fresh();
      const r = initSigning({ repoRoot: consumerRoot, projectName: config.project.name, keyringPath: config.signing.keyring, commit: true, who });
      return { keyId: r.keyId, committed: r.committed, ...(r.committed ? { published: await publishPolicy(consumerRoot, "turn on certificate signing", who) } : {}) };
    },
    forgetGithubToken: async () => ({ removed: forgetSavedGithubToken(consumerRoot) }),
    reloadControls: async () => floorControls(consumerRoot, await fresh()),
    reloadContext: async () => floorContext(consumerRoot, await fresh()),
    agentCredentials: {
      save: (input, who) => saveAgentCredential(consumerRoot, input, who),
      forget: (agent) => forgetAgentCredential(consumerRoot, agent),
    },
  };
}

/** The Settings page's reads and writes, each re-reading the project's config. */
export function floorSettings(consumerRoot: string, org?: { readonly signOffRoles: () => Promise<readonly string[]>; /** The platform's queue: a bootstrap is a worker's job there (BOOT.12). */ readonly bootstrapQueue?: BootstrapQueue }): FloorSettings {
  return {
    describe: async () => {
      const config = await loadConfig(consumerRoot, terafactoryRoot());
      // The branch's merge rules beside the switch: asked of GitHub only; another host is not asked.
      const mergeRules = config.project.git_host === "github" ? await keptMergeRules({ consumerRoot, branch: config.project.default_base, gitHost: "github", terafactoryRoot: terafactoryRoot() }) : null;
      return describeSettings(consumerRoot, config, { mergeRules, ...(org ? { signOffRoles: await org.signOffRoles() } : {}) });
    },
    download: () => readFileSync(configPathFor(consumerRoot), "utf8"),
    save: async (input, who) => {
      const saved = await saveSettings(consumerRoot, terafactoryRoot(), input, who);
      return saved.committed ? { ...saved, published: await publishPolicy(consumerRoot, `change settings: ${saved.changed.join(", ")}`, who) } : saved;
    },
    agent: async (agent) => agentStatus(consumerRoot, agent),
    // A regulatory pack's setup (ADR-099): the repository read, the documents kept and drafted, the pack turned on.
    compliance: complianceControls(consumerRoot, org),
    // The default branch requires terafactory/certify before a merge; who asked is logged, and GitHub keeps its own audit of the rule change.
    requireCertify: async (who) => {
      const config = await loadConfig(consumerRoot, terafactoryRoot());
      const r = await requireCertify({ consumerRoot, branch: config.project.default_base, gitHost: config.project.git_host, terafactoryRoot: terafactoryRoot() });
      process.stderr.write(`${JSON.stringify({ event: "settings.require_certify", by: who.id, branch: config.project.default_base, ok: r.ok, detail: r.detail })}\n`);
      return r;
    },
    // The project's secrets for its checks, sealed and audited by name.
    secrets: {
      describe: async () => describeSecrets(consumerRoot),
      set: async (name, value, who) => setSecret(consumerRoot, name, value, who),
      remove: async (name, who) => removeSecret(consumerRoot, name, who),
    },
    // Who signs in and with which roles, committed as a policy change naming who changed it.
    people: {
      describe: async () => describePeople(consumerRoot, await loadConfig(consumerRoot, terafactoryRoot())),
      save: async (members, who, mappings) => {
        const saved = await savePeople(consumerRoot, terafactoryRoot(), members, who, mappings);
        return saved.committed ? { ...saved, published: await publishPolicy(consumerRoot, `change people: ${saved.changed.join("; ")}`, who) } : saved;
      },
    },
    // Each ready agent's models, read from the agent in a throwaway folder so no session lands in the project.
    models: async (refresh) => {
      const now = await loadConfig(consumerRoot, terafactoryRoot());
      const sources = SETTINGS_AGENTS.map((agent) => agentReadinessHere(consumerRoot, agent)).filter((r) => r.ready).map((r) => ({
        agent: r.agent,
        ...(r.version ? { version: r.version } : {}),
        ...credentialMark(consumerRoot, r.agent),
        read: async () => {
          const station = { ...builderStation(now), harness: r.agent as Station["harness"], autonomy: "low" as const, allowed_commands: [] };
          const client = harnessFor(now, loadWorkflow(managedFilePath(consumerRoot, "WORKFLOW.md")), consumerRoot, undefined, station, undefined, "list");
          if (!client.listModels) throw new Error("this agent's client cannot list its models");
          const dir = mkdtempSync(join(tmpdir(), "tera-models-"));
          try {
            return await client.listModels(dir);
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        },
      }));
      return agentCatalogs(consumerRoot, sources, refresh);
    },
    // The agent drafts the checks a repository's CI does not show; the person approves them with Save.
    draftChecks: async () => {
      const agent = existsSync(managedFilePath(consumerRoot, "WORKFLOW.md")) ? await readOnlyAgent(consumerRoot) : undefined;
      if (!agent) return { ok: false as const, detail: "no agent is chosen to draft them; choose one above, or add the checks by hand" };
      return draftChecks(consumerRoot, { ...agent, skill: skillDir(consumerRoot, (await loadConfig(consumerRoot, terafactoryRoot())).factory.checks_skill, "checks-drafting"), terafactoryRoot: terafactoryRoot() });
    },
    // The codebase narrative: the agent drafts it read-only from the survey, the guidance and recent history; a person approves it.
    draftNarrative: async () => {
      const agent = existsSync(managedFilePath(consumerRoot, "WORKFLOW.md")) ? await readOnlyAgent(consumerRoot) : undefined;
      if (!agent) return { ok: false as const, detail: "no agent is chosen to draft it; choose one above, or write the narrative in AGENTS.md by hand" };
      const config = await loadConfig(consumerRoot, terafactoryRoot());
      // What a registered extension indexed of the base revision belongs in the narrative.
      const facts = await extensions.setup()?.narrativeFacts?.(consumerRoot, config, config.project.default_base);
      return draftNarrative(consumerRoot, { ...agent, skill: skillDir(consumerRoot, config.factory.narrative_skill, "codebase-narrative"), map: mapRepository(consumerRoot), guidance: findGuidance(consumerRoot), ...(facts ? { extension: facts } : {}) });
    },
    // The project's bootstrap: what it proved, what it could not fix, and the actions on each finding (BOOT.3, BOOT.4).
    bootstrap: floorBootstrap(consumerRoot, { trackerTarget: async (): Promise<TrackerTarget> => bootstrapTracker(consumerRoot), ...(org?.bootstrapQueue ? { queue: org.bootstrapQueue } : {}) }),
    approveNarrative: async (narrative, who) => {
      const read = narrativeFromAnswer(narrative);
      if ("problem" in read) throw new SettingsError(`the narrative is refused: ${read.problem}`, "settings.invalid");
      writeNarrative(consumerRoot, read.narrative, { date: new Date().toISOString().slice(0, 10), base: baseRevision(consumerRoot), by: who.id }, who);
      // On the platform the narrative is kept with the settings and applies now; nothing goes to the repository (ADR-090).
      if (settingsManaged(consumerRoot)) return { committed: false };
      const committed = commitPolicy(consumerRoot, ["AGENTS.md"], "Approve the codebase narrative (terafactory floor)", who);
      return committed ? { committed, published: await publishPolicy(consumerRoot, "approve the codebase narrative", who) } : { committed };
    },
  };
}

/** The compliance setup's actions for the project, with the organization's sign-off roles where there is one. */
function complianceControls(consumerRoot: string, org?: { readonly signOffRoles: () => Promise<readonly string[]> }): FloorCompliance {
  const root = terafactoryRoot();
  const deps: ComplianceDeps = {
    ...(org ? { signOffRoles: org.signOffRoles } : {}),
    // The documents are drafted by the project's agent, read-only, as the narrative is; without one, from the templates.
    agent: async () => (existsSync(managedFilePath(consumerRoot, "WORKFLOW.md")) ? readOnlyAgent(consumerRoot) : undefined),
    tracker: () => bootstrapTracker(consumerRoot),
  };
  return {
    describe: (pack) => describeCompliance(consumerRoot, root, pack, deps),
    start: (pack, who) => startSetup(consumerRoot, root, pack, who),
    save: (pack, settings, who) => saveSetup(consumerRoot, root, pack, settings, who, deps),
    draft: (pack, who) => draftDocuments(consumerRoot, root, pack, who, deps),
    edit: (pack, document, text, who) => editDocument(consumerRoot, root, pack, document, text, who),
    confirm: (pack, document, version, who) => confirmKeptDocument(consumerRoot, root, pack, document, version, who),
    answer: (pack, document, version, answers, who) => answerDocument(consumerRoot, root, pack, document, version, answers, who),
    turnOn: (pack, who) => turnOn(consumerRoot, root, pack, who, deps),
    off: (pack, who) => switchOff(consumerRoot, root, pack, who),
    raise: (pack, need) => raiseMissing(consumerRoot, need, deps),
  };
}

/** Runs `terafactory run` detached in the project, logging to .terafactory/runtime/line.log. */
/**
 * Ends the line's loop on this machine: SIGTERM, which the loop
 * handles by finishing its pass and removing line.json. `not_running` when
 * no loop is alive; refused for a loop on another host, which this floor
 * cannot signal.
 */
export function endLine(consumerRoot: string): { readonly ok: true; readonly pid: number } | { readonly ok: false; readonly reason: "not_running" | "other_host"; readonly detail: string } {
  const running = readLine(consumerRoot);
  if (!running) return { ok: false, reason: "not_running", detail: "the line is not running" };
  if (running.host !== hostname()) return { ok: false, reason: "other_host", detail: `the line runs on ${running.host}; stop it there` };
  process.kill(running.pid, "SIGTERM");
  return { ok: true, pid: running.pid };
}

export function startLine(consumerRoot: string): { readonly ok: true; readonly pid: number } | { readonly ok: false; readonly detail: string } {
  const running = readLine(consumerRoot);
  if (running) return { ok: false, detail: `the line is already running (pid ${running.pid})` };
  mkdirSync(runtimeDir(consumerRoot), { recursive: true });
  const log = openSync(join(runtimeDir(consumerRoot), "line.log"), "a");
  try {
    const child = spawn(process.execPath, [join(terafactoryRoot(), "cli", "bin", "terafactory.mjs"), "run"], { cwd: consumerRoot, detached: true, stdio: ["ignore", log, log], env: process.env });
    child.unref();
    return child.pid === undefined ? { ok: false, detail: "the line process did not start" } : { ok: true, pid: child.pid };
  } finally {
    closeSync(log);
  }
}

// A loop told to stop finishes its wait at once; ten seconds covers ending a pass that was between steps.
const LINE_STOP_WAIT_MS = 10_000;
// After SIGKILL the process is gone within moments; this bounds the wait for the kernel to reap it.
const LINE_KILL_WAIT_MS = 5_000;
// How often the restart looks for the old loop's exit.
const LINE_STOP_POLL_MS = 100;

async function exited(pid: number, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs;
  while (processAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, LINE_STOP_POLL_MS));
  }
  return true;
}

/**
 * Ends the line process on this machine without recording a stop: SIGTERM,
 * then SIGKILL if it does not end (a hung loop). Units a killed pass left
 * mid-station halt `stalled` on the next loop's first pass.
 */
export async function stopLineProcess(consumerRoot: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly failure_mode: "line.other_host" | "line.stop_failed"; readonly detail: string }> {
  const running = readLine(consumerRoot);
  if (!running) return { ok: true };
  if (running.host !== hostname()) return { ok: false, failure_mode: "line.other_host", detail: `the line runs on ${running.host}; stop it there` };
  process.kill(running.pid, "SIGTERM");
  if (!(await exited(running.pid, LINE_STOP_WAIT_MS))) {
    process.kill(running.pid, "SIGKILL");
    if (!(await exited(running.pid, LINE_KILL_WAIT_MS))) return { ok: false, failure_mode: "line.stop_failed", detail: `the line (pid ${running.pid}) did not stop` };
  }
  return { ok: true };
}

/**
 * Restarts a line that is backing off or no longer making passes:
 * the audit trail is verified first and a broken one is named, never
 * restarted over; then the running loop on this machine is stopped
 * (SIGTERM, then SIGKILL if it does not end: a hung loop), and a new one is
 * started. Units a killed pass left mid-station halt `stalled` on the new
 * loop's first pass.
 */
export async function restartLine(consumerRoot: string): Promise<{ readonly ok: true; readonly pid: number } | { readonly ok: false; readonly failure_mode: string; readonly detail: string }> {
  try {
    assertAuditChainsIntact(consumerRoot);
  } catch (err) {
    if (err instanceof AuditChainBrokenError) return { ok: false, failure_mode: err.failure_mode, detail: err.message };
    throw err;
  }
  const stopped = await stopLineProcess(consumerRoot);
  if (!stopped.ok) return { ok: false, failure_mode: stopped.failure_mode, detail: stopped.detail.replace("stop it there", "restart it there") };
  const started = startLine(consumerRoot);
  return started.ok ? started : { ok: false, failure_mode: "line.start_failed", detail: started.detail };
}

/** The agent's saved credential as its model list depends on it: the kind and when it was saved, never a value. */
function credentialMark(consumerRoot: string, agent: string): { credential?: string } {
  const saved = readCredentials(consumerRoot).credentials[agent];
  return saved ? { credential: `${saved.kind}@${saved.saved_at}` } : {};
}

/** Where a bootstrap's stories are raised: the kanban file, the project's tracker, or nowhere. */
/** Where a project's bootstrap raises its findings as stories: the floor's kanban, or the tracker adapter. */
export async function bootstrapTracker(consumerRoot: string): Promise<TrackerTarget> {
  const config = await loadConfig(consumerRoot, terafactoryRoot());
  const controls = existsSync(managedFilePath(consumerRoot, "WORKFLOW.md")) ? floorControls(consumerRoot, config) : undefined;
  if (controls?.tracker.kind === "kanban") return { kind: "kanban", path: controls.tracker.kanbanPath, keyPrefix: controls.tracker.keyPrefix };
  const impl = config.project.tracker;
  if (impl && impl !== "none") return { kind: "adapter", impl, projectKey: config.project.tracker_key, issueType: config.project.tracker_issue_types.story, terafactoryRoot: terafactoryRoot(), ...(controls && controls.tracker.backlogStates.length > 0 ? { backlogStates: controls.tracker.backlogStates } : {}) };
  return { kind: "none" };
}

