// The tracker poll loop, candidate selection, and dispatch-state
// reconciliation (W3-CORE-003, FR-LOOP-01, FR-INTAKE-01). Normative
// source: openai/symphony SPEC.md §8 (Polling, Scheduling, and
// Reconciliation).
//
// Scope note: this module implements §8.1 (tick sequence), §8.2
// (candidate selection + sort), §8.3 (concurrency), and §8.5 Part B
// (tracker-state reconciliation for running issues). §8.4 (retry/backoff
// after a worker exits) and §8.5 Part A (stall detection from live
// session timestamps) need real attempt/session timing data that only
// exists once the harness runner (W3-RUNNER-001/002) is built — they are
// not implemented here and are not required by this story's acceptance
// criteria.

import type { Issue } from "./workflow.ts";
import type { TrackerAdapter } from "./tracker.ts";

export interface TrackerConfig {
  readonly active_states: readonly string[];
  readonly terminal_states: readonly string[];
  readonly required_labels: readonly string[];
}

export interface AgentConfig {
  readonly max_concurrent_agents: number;
  readonly max_concurrent_agents_by_state?: Readonly<Record<string, number>>;
}

function normalizeState(state: string): string {
  return state.trim().toLowerCase();
}

function hasRequiredLabels(issue: Issue, required: readonly string[]): boolean {
  const labels = new Set(issue.labels.map((l) => l.toLowerCase()));
  return required.every((label) => labels.has(label.toLowerCase()));
}

/** SPEC.md §8.2's `issue_routable` — dispatchable + required labels only. State/claims/concurrency are checked separately. */
export function isRoutable(issue: Issue, tracker: TrackerConfig): boolean {
  return issue.dispatchable && hasRequiredLabels(issue, tracker.required_labels);
}

function isActive(issue: Issue, tracker: TrackerConfig): boolean {
  const state = normalizeState(issue.state);
  const active = new Set(tracker.active_states.map(normalizeState));
  const terminal = new Set(tracker.terminal_states.map(normalizeState));
  return active.has(state) && !terminal.has(state);
}

function isTerminal(issue: Issue, tracker: TrackerConfig): boolean {
  const terminal = new Set(tracker.terminal_states.map(normalizeState));
  return terminal.has(normalizeState(issue.state));
}

const PRIORITY_BUCKET = new Set([1, 2, 3, 4]);

/** SPEC.md §8.2 sort: priority 1..4 ascending first, then oldest created_at, then identifier. */
export function sortByDispatchPriority(issues: readonly Issue[]): Issue[] {
  return [...issues].sort((a, b) => {
    const aBucketed = a.priority !== null && PRIORITY_BUCKET.has(a.priority);
    const bBucketed = b.priority !== null && PRIORITY_BUCKET.has(b.priority);
    if (aBucketed !== bBucketed) return aBucketed ? -1 : 1;
    if (aBucketed && bBucketed && a.priority !== b.priority) return a.priority! - b.priority!;

    const aCreated = a.created_at;
    const bCreated = b.created_at;
    if (aCreated !== bCreated) {
      if (aCreated === null) return 1;
      if (bCreated === null) return -1;
      if (aCreated !== bCreated) return aCreated < bCreated ? -1 : 1;
    }

    return a.identifier < b.identifier ? -1 : a.identifier > b.identifier ? 1 : 0;
  });
}

function availableSlots(runningCount: number, max: number): number {
  return Math.max(max - runningCount, 0);
}

function availableSlotsForState(
  state: string,
  runningCountForState: number,
  runningCountGlobal: number,
  agent: AgentConfig,
): number {
  const perState = agent.max_concurrent_agents_by_state?.[normalizeState(state)];
  if (perState !== undefined && Number.isInteger(perState) && perState > 0) {
    return availableSlots(runningCountForState, perState);
  }
  return availableSlots(runningCountGlobal, agent.max_concurrent_agents);
}

export interface CandidateSelectionInput {
  readonly candidates: readonly Issue[];
  readonly running: ReadonlyMap<string, Issue>;
  readonly claimed: ReadonlySet<string>;
  readonly tracker: TrackerConfig;
  readonly agent: AgentConfig;
}

/** SPEC.md §8.2 — the full eligibility + sort + slot-limited selection, as one pure function. */
export function selectDispatchable(input: CandidateSelectionInput): Issue[] {
  const { candidates, running, claimed, tracker, agent } = input;
  const runningByState = new Map<string, number>();
  for (const issue of running.values()) {
    const key = normalizeState(issue.state);
    runningByState.set(key, (runningByState.get(key) ?? 0) + 1);
  }

  const eligible = candidates.filter(
    (issue) =>
      issue.id !== "" &&
      issue.identifier !== "" &&
      issue.state !== "" &&
      isActive(issue, tracker) &&
      isRoutable(issue, tracker) &&
      !running.has(issue.id) &&
      !claimed.has(issue.id),
  );
  const sorted = sortByDispatchPriority(eligible);

  const selected: Issue[] = [];
  let globalRunning = running.size;
  const perStateRunning = new Map(runningByState);
  for (const issue of sorted) {
    const stateKey = normalizeState(issue.state);
    const globalSlots = availableSlots(globalRunning, agent.max_concurrent_agents);
    if (globalSlots <= 0) break;
    const stateSlots = availableSlotsForState(stateKey, perStateRunning.get(stateKey) ?? 0, globalRunning, agent);
    if (stateSlots <= 0) continue;
    selected.push(issue);
    globalRunning++;
    perStateRunning.set(stateKey, (perStateRunning.get(stateKey) ?? 0) + 1);
  }
  return selected;
}

export type ReconcileReason = "terminal" | "no_longer_routable" | "no_longer_active";

export interface PollLoopHooks {
  dispatch(issue: Issue): void;
  /** Called for a running issue that must stop; `cleanWorkspace` is true only for a terminal-state stop (§8.5). */
  stop(unitId: string, reason: ReconcileReason, cleanWorkspace: boolean): void;
}

/**
 * One tick: reconciliation (§8.5 Part B) first, then candidate fetch +
 * selection + dispatch (§8.1 steps 1-5). Per-tick validation failure
 * (a thrown tracker error during candidate fetch) skips dispatch for
 * this tick only — reconciliation has already run.
 */
export class PollLoop {
  private readonly running = new Map<string, Issue>();
  private readonly claimed = new Set<string>();

  constructor(
    private readonly tracker: TrackerAdapter,
    private readonly trackerConfig: TrackerConfig,
    private readonly agentConfig: AgentConfig,
    private readonly hooks: PollLoopHooks,
  ) {}

  getRunning(): ReadonlyMap<string, Issue> {
    return this.running;
  }

  async tick(): Promise<void> {
    await this.reconcile();

    let candidates: Issue[];
    try {
      candidates = await this.tracker.fetchIssuesByStates(this.trackerConfig.active_states);
    } catch {
      return; // §8.1: per-tick validation/fetch failure skips dispatch this tick only
    }

    const selected = selectDispatchable({
      candidates,
      running: this.running,
      claimed: this.claimed,
      tracker: this.trackerConfig,
      agent: this.agentConfig,
    });

    for (const issue of selected) {
      this.claimed.add(issue.id);
      this.running.set(issue.id, issue);
      this.hooks.dispatch(issue);
    }
  }

  private async reconcile(): Promise<void> {
    if (this.running.size === 0) return;
    let refreshed: Issue[];
    try {
      refreshed = await this.tracker.fetchIssuesByIds([...this.running.keys()]);
    } catch {
      return; // §8.5: state refresh failure keeps workers running, retried next tick
    }
    const byId = new Map(refreshed.map((i) => [i.id, i]));

    for (const id of [...this.running.keys()]) {
      const current = byId.get(id);
      if (!current) continue; // no longer visible in scope; not addressed by this story
      if (isTerminal(current, this.trackerConfig)) {
        this.running.delete(id);
        this.claimed.delete(id);
        this.hooks.stop(id, "terminal", true);
      } else if (isActive(current, this.trackerConfig) && isRoutable(current, this.trackerConfig)) {
        this.running.set(id, current); // update the in-memory snapshot
      } else if (isActive(current, this.trackerConfig)) {
        this.running.delete(id);
        this.claimed.delete(id);
        this.hooks.stop(id, "no_longer_routable", false);
      } else {
        this.running.delete(id);
        this.claimed.delete(id);
        this.hooks.stop(id, "no_longer_active", false);
      }
    }
  }
}
