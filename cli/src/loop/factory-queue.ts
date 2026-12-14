// The factory's own work queue (ADR-104 §2, FR-LEGACY-13): work a
// person starts on the floor that is the factory's to do, not the team's to
// plan, such as recovering a domain's business rules. It is a kanban.md kept
// in the runtime directory, never in the repository (ADR-090) and never in the
// tracker, read beside the tracker by every pass. A unit taken from it writes
// its status back here, as a kanban.md unit does.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { insertUnderHeading } from "../services/backlog.ts";
import { KanbanMdTracker, parseKanbanMd } from "./kanban-tracker.ts";
import type { TrackerAdapter } from "./tracker.ts";
import type { Issue, WorkflowDefinition } from "./workflow.ts";

/** Relative to the project's root, so the kanban.md write-back paths resolve it as they resolve kanban.md. */
export const FACTORY_QUEUE_PATH = ".terafactory/runtime/factory-queue.md";
/** The label of a new product's planning unit: its stories go to the project's tracker, not the queue. */
export const PLAN_LABEL = "plan";
/** A planning unit whose words the person confirmed are what to build: planned as written, with no reading asked (ADR-109). */
export const PLAN_CONFIRMED_LABEL = "plan-confirmed";
/** Every planning unit is named with this, then a digest of its description. */
export const PLAN_UNIT_PREFIX = "PLAN-";

export interface QueuedWork {
  readonly identifier: string;
  readonly title: string;
  readonly description: string;
  readonly labels: readonly string[];
}

const queueFile = (root: string): string => join(root, FACTORY_QUEUE_PATH);

/** The identifiers the queue holds, in any state. */
export function queuedIds(root: string): ReadonlySet<string> {
  const path = queueFile(root);
  if (!existsSync(path)) return new Set();
  return new Set(parseKanbanMd(readFileSync(path, "utf8")).good.map((l) => l.identifier));
}

/** The work the queue holds, in any state, with its description: what a planning unit was asked to plan, before and after the line takes it. */
export function queuedWork(root: string): readonly { readonly identifier: string; readonly description: string }[] {
  const path = queueFile(root);
  if (!existsSync(path)) return [];
  return parseKanbanMd(readFileSync(path, "utf8")).good.map((l) => ({ identifier: l.identifier, description: l.description ?? "" }));
}

/** Puts work in the queue under `state`, once: an identifier already queued is left as it is. Returns whether it was added. */
export function enqueue(root: string, work: QueuedWork, state: string): boolean {
  if (queuedIds(root).has(work.identifier)) return false;
  const path = queueFile(root);
  mkdirSync(dirname(path), { recursive: true });
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : ["# The factory's own work (terafactory; not the team's backlog)"];
  const body = work.description.split("\n").map((l) => l.trim()).filter((l) => l !== "").map((l) => `  ${l}`);
  insertUnderHeading(lines, state, [`- [${work.identifier}] ${work.title.replace(/[\r\n]+/g, " ")}${work.labels.map((l) => ` #${l}`).join("")}`, ...body]);
  atomicWriteFileSync(path, `${lines.join("\n").replace(/\n+$/, "")}\n`);
  return true;
}

/** Takes queued work back out, with its description lines, before the line takes it. Returns whether it was there. */
export function withdraw(root: string, identifier: string): boolean {
  const path = queueFile(root);
  if (!queuedIds(root).has(identifier)) return false;
  const lines = readFileSync(path, "utf8").split("\n");
  const at = lines.findIndex((l) => l.startsWith(`- [${identifier}]`));
  let end = at + 1;
  while (end < lines.length && lines[end]!.startsWith("  ")) end++;
  lines.splice(at, end - at);
  atomicWriteFileSync(path, `${lines.join("\n").replace(/\n+$/, "")}\n`);
  return true;
}

/** The workflow a queued unit runs under: the project's, with the queue as its kanban.md. */
export function queueWorkflow(workflow: WorkflowDefinition): WorkflowDefinition {
  return { ...workflow, config: { ...workflow.config, tracker: { ...(workflow.config.tracker ?? {}), path: FACTORY_QUEUE_PATH } } };
}

/** The project's tracker with the factory's queue read beside it; ids route to the side that holds them. */
export class WithFactoryQueue implements TrackerAdapter {
  private readonly queue: KanbanMdTracker;
  constructor(private readonly root: string, private readonly primary: TrackerAdapter) {
    this.queue = new KanbanMdTracker(queueFile(root));
  }

  async fetchIssuesByStates(states: readonly string[]): Promise<Issue[]> {
    const [own, queued] = await Promise.all([this.primary.fetchIssuesByStates(states), this.queue.fetchIssuesByStates(states)]);
    const taken = new Set(own.map((i) => i.identifier));
    return [...own, ...queued.filter((i) => !taken.has(i.identifier))];
  }

  async fetchIssuesByIds(ids: readonly string[]): Promise<Issue[]> {
    const mine = queuedIds(this.root);
    const [own, queued] = await Promise.all([this.primary.fetchIssuesByIds(ids.filter((i) => !mine.has(i))), this.queue.fetchIssuesByIds(ids.filter((i) => mine.has(i)))]);
    return [...own, ...queued];
  }
}
