// The ticket as the loop prompts it: the tracker's own text, then
// what the floor recorded for it on the run, in order: the acceptance
// criteria approved when it was taken in, which replace any the
// ticket carries,
// and each clarification or answer a person added (intake.clarified). On kanban.md a
// clarification is a line under the card, already in the ticket's text, so
// it is not added twice. Dispatch builds the prompt from this, and
// correct_input compares against it, so both read the same ticket.

import { existsSync } from "node:fs";

import { readEventLog } from "./event-log.ts";
import { eventsPath } from "./run-registry.ts";
import { approvedCriteriaLines, criteriaForTicket } from "./traceability.ts";
import type { Issue } from "./workflow.ts";
import type { PayloadIntakeClarified } from "../types/generated/events/intake-clarified.ts";

export function ticketAsPrompted(runDir: string, issue: Issue, trackerKind: string): Issue {
  let description = issue.description ?? "";
  const approved = approvedCriteriaLines(runDir);
  const own = criteriaForTicket(issue) !== null;
  if (approved) description = `${description}\n\nAcceptance criteria (approved on the floor${own ? "; these replace any the ticket states above" : ""}):\n${approved.join("\n")}`;
  // This ticket's own: a run's log can hold another ticket's clarifications.
  const clarified = trackerKind === "kanban" || !existsSync(eventsPath(runDir)) ? [] : readEventLog(eventsPath(runDir)).filter((e) => e.type === "intake.clarified" && (e.payload as { ticket?: unknown }).ticket === issue.identifier).map((e) => e.payload as unknown as PayloadIntakeClarified);
  // An answer is shown with the questions it answers, so "yes" still means something to the agent.
  if (clarified.length > 0) description = `${description}\n\nClarifications (added on the floor):\n${clarified.map((c) => c.questions ? `- ${c.by} answered your questions (${c.questions.join(" / ")}): ${c.text}` : `- ${c.by}: ${c.text}`).join("\n")}`;
  return description === (issue.description ?? "") ? issue : { ...issue, description: description.trimStart() };
}
