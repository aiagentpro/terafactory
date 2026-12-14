// What is left between a project that was added and its first certified
// change, from facts the floor already records (ADR-051): no step is
// ticked by a click. The same list serves the hosted platform's project; the
// Team Server keeps its own, which adds the server's steps. A new product
// started from a description has its own five steps, in the order a person
// takes them (ADR-109, ADR-110).

import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { Capability } from "./authz.ts";
import { discardedPlans } from "../services/product-plan.ts";

export interface ChecklistStep {
  readonly id: string;
  readonly done: boolean;
  /** What doing it means. */
  readonly label: string;
  /** The page that does it, within the project. */
  readonly href: string;
  /** Who does it, in the product's words. */
  readonly who: string;
  readonly optional?: boolean;
  /** What a person needs to take it; none when the line does it. */
  readonly takes?: Capability;
  /** Whether the person asking may take it; set by the floor for its viewer. */
  readonly yours?: boolean;
}

export interface ProjectChecklist {
  readonly steps: readonly ChecklistStep[];
  readonly first_ticket_at: string | null;
  readonly first_certified_at: string | null;
}

export interface ProjectFacts {
  /** The tracker is one terafactory reads tickets from (not the local kanban.md), with the states to read. */
  readonly trackerConnected: boolean;
  /** On the platform: an agent's key is saved. Undefined where agents sign in on the machine, so no such step. */
  readonly agentKeySaved?: boolean;
  /** `factory.harness`; "none" is no agent. */
  readonly harness: string;
  readonly events: readonly EventEnvelope[];
  /** A new product, started from a description: how many checks its policy requires now (ADR-109). */
  readonly greenfield?: { readonly requiredChecks: number };
}

const isPlan = (id: string | null | undefined): boolean => typeof id === "string" && id.startsWith("PLAN-");

/** The walking skeleton of the latest product plan not discarded: its first story, which every other depends on. */
function skeletonOf(events: readonly EventEnvelope[]): string | null {
  const discarded = discardedPlans(events);
  const plan = [...events].reverse().find((e) => e.type === "unit.decomposed" && isPlan(e.unit_id) && !discarded.has(e.unit_id!));
  return (plan?.payload as { children?: { key?: string }[] } | undefined)?.children?.[0]?.key ?? null;
}

/** A new product's five steps, then its first certified story (ADR-109, ADR-110). */
function greenfieldSteps(f: ProjectFacts, tracker: ChecklistStep, firstCertified: boolean): ChecklistStep[] {
  const skeleton = skeletonOf(f.events);
  const touched = (key: string | null, types: readonly string[]): boolean => key !== null && f.events.some((e) => e.unit_id === key && types.includes(e.type));
  const merged = firstCertified || touched(skeleton, ["unit.merged", "merge.merged"]);
  // A plan discarded, a description read as no software, or a planning unit stopped before its answer leaves nothing to approve: the product is described again.
  const answered = new Set(f.events.filter((e) => (e.type === "unit.decomposed" || e.type === "plan.triaged") && isPlan(e.unit_id)).map((e) => e.unit_id!));
  const lastState = new Map(f.events.filter((e) => e.type === "unit.state_changed" && isPlan(e.unit_id)).map((e) => [e.unit_id!, (e.payload as { to?: string }).to]));
  const stopped = [...lastState].filter(([u, to]) => to === "halted" && !answered.has(u)).map(([u]) => u);
  const unplanned = new Set([...discardedPlans(f.events), ...f.events.filter((e) => e.type === "plan.triaged" && isPlan(e.unit_id)).map((e) => e.unit_id!), ...stopped]);
  return [
    { id: "agent", done: f.harness !== "none" && f.agentKeySaved !== false, label: "Set up the agent that builds: choose it and give it a model key", href: "/agents", who: "an Engineering Lead", takes: "configure_policy" },
    { id: "describe", done: f.events.some((e) => isPlan(e.unit_id) && !unplanned.has(e.unit_id!)), label: "Describe what to build", href: "/", who: "the Product Owner", takes: "enter_work" },
    { id: "approve", done: merged || touched(skeleton, ["intake.received", "unit.state_changed"]), label: "Review the planned stories and approve the plan", href: "/", who: "the Product Owner", takes: "target_backlog" },
    { id: "merge_first", done: merged, label: "Review and merge the first story, the app's starting point", href: skeleton ? `/units/${encodeURIComponent(skeleton)}` : "/", who: "an Engineering Lead", takes: "merge_pull_request" },
    { id: "checks", done: (f.greenfield?.requiredChecks ?? 0) > 0, label: "Turn on the checks the first story added, so every later story is certified", href: "/environment", who: "an Engineering Lead", takes: "configure_policy" },
    { id: "first_certified", done: firstCertified, label: "See the first story certified", href: "/history", who: "terafactory does it" },
    { ...tracker, optional: true },
  ];
}

export function projectChecklist(f: ProjectFacts): ProjectChecklist {
  const firstTicket = f.events.find((e) => e.type === "unit.state_changed" || e.type === "intake.received");
  const firstCertified = f.events.find((e) => e.type === "certify.decided" && (e.payload as { verdict?: string }).verdict === "CERTIFIED");
  // Passed on purpose at setup: said as such, never as connected.
  const skipped = !f.trackerConnected && f.events.some((e) => e.type === "operator_action" && (e.payload as { action?: string }).action === "skip_tracker");
  const tracker: ChecklistStep = skipped
    ? { id: "no_tracker", done: true, optional: true, label: "No tracker for now: work comes from your plans and Add work until one is connected", href: "/connections", who: "an Admin", takes: "configure_connections" }
    : { id: "tracker", done: f.trackerConnected, label: "Connect the tracker the tickets come from", href: "/connections", who: "an Admin", takes: "configure_connections" };
  // A new product needs no tracker to start: its stories wait in the backlog here until one is connected.
  if (f.greenfield) return { steps: greenfieldSteps(f, tracker, firstCertified !== undefined), first_ticket_at: firstTicket?.ts ?? null, first_certified_at: firstCertified?.ts ?? null };
  const steps: ChecklistStep[] = [
    tracker,
    ...(f.agentKeySaved === undefined ? [] : [{ id: "agent_key", done: f.agentKeySaved, label: "Save an agent's key", href: "/connections", who: "an Admin", takes: "manage_credentials" as const }]),
    { id: "agent", done: f.harness !== "none", label: "Choose the agent that builds", href: "/settings", who: "an Engineering Lead", takes: "configure_policy" },
    { id: "first_ticket", done: firstTicket !== undefined, label: "Send a ticket from the Backlog", href: "/", who: "anyone who sends work", takes: "enter_work" },
    { id: "first_certified", done: firstCertified !== undefined, label: "See the first change certified", href: "/history", who: "the line does it; a person reviews the pull request" },
  ];
  return { steps, first_ticket_at: firstTicket?.ts ?? null, first_certified_at: firstCertified?.ts ?? null };
}
