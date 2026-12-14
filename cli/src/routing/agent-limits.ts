// Agents whose account hit a usage limit, and until when. The
// loop sets a limited agent aside and hands its ticket to the next ready one
// policy names (`factory.fallback`), so one vendor's limit does not stop the
// line. Kept with the factory's runtime state, so every pass and the floor
// see the same limits; an entry past its time is simply over.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";

export interface AgentLimit {
  readonly agent: string;
  /** When the agent may be asked again, ISO-8601. */
  readonly until: string;
  /** The station whose session hit it: builder or inspector. */
  readonly station: string;
  /** The agent's own words, redacted by the caller. */
  readonly reason: string;
  /** The account's credit or quota is spent: it ends when a person adds credit, so it is asked again only after a long wait. */
  readonly exhausted?: boolean;
}

const FILE = "agent-limits.json";
const MINUTE_MS = 60_000;
// A reset time a message names is trusted only this far ahead; anything later is read as the policy cooldown.
const MAX_NAMED_WAIT_MS = 7 * 24 * 60 * MINUTE_MS;
// A spent account does not reset on a clock: asked again every six hours rather than every cooldown, once a person has been told.
export const EXHAUSTED_COOLDOWN_MINUTES = 360;

const path = (consumerRoot: string): string => join(runtimeDir(consumerRoot), FILE);

function read(consumerRoot: string): AgentLimit[] {
  if (!existsSync(path(consumerRoot))) return [];
  try {
    const raw = JSON.parse(readFileSync(path(consumerRoot), "utf8")) as unknown;
    return Array.isArray(raw) ? (raw as AgentLimit[]).filter((l) => typeof l?.agent === "string" && typeof l?.until === "string") : [];
  } catch {
    // An unreadable file holds no limit: every agent is asked, and the next limit rewrites it.
    return [];
  }
}

/** The agents still limited at `now`, by agent. */
export function limitedAgents(consumerRoot: string, now: Date): ReadonlyMap<string, AgentLimit> {
  return new Map(read(consumerRoot).filter((l) => Date.parse(l.until) > now.getTime()).map((l) => [l.agent, l]));
}

/** Records `limit`, replacing any earlier one for the same agent and dropping those already over. */
export function markLimited(consumerRoot: string, limit: AgentLimit, now: Date): void {
  const kept = read(consumerRoot).filter((l) => l.agent !== limit.agent && Date.parse(l.until) > now.getTime());
  mkdirSync(runtimeDir(consumerRoot), { recursive: true });
  atomicWriteFileSync(path(consumerRoot), `${JSON.stringify([...kept, limit], null, 2)}\n`);
}

/**
 * When an agent whose account hit its limit may be asked again: the time its
 * message names ("try again at 2:32 PM", "resets at 14:32", "in 3 hours", an
 * ISO time, or a Unix time after a `|` as Claude prints it), else `now` plus
 * the policy's cooldown, or six hours for an account whose credit is spent.
 */
export function limitUntil(message: string, now: Date, cooldownMinutes: number, exhausted = false): Date {
  const fallback = new Date(now.getTime() + (exhausted ? Math.max(cooldownMinutes, EXHAUSTED_COOLDOWN_MINUTES) : cooldownMinutes) * MINUTE_MS);
  const named = namedTime(message, now);
  return named && named.getTime() > now.getTime() && named.getTime() - now.getTime() <= MAX_NAMED_WAIT_MS ? named : fallback;
}

function namedTime(message: string, now: Date): Date | null {
  const epoch = /\|(\d{10})\b/.exec(message);
  if (epoch) return new Date(Number(epoch[1]) * 1000);
  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\b/.exec(message);
  if (iso && !Number.isNaN(Date.parse(iso[1]!))) return new Date(iso[1]!);
  const after = /\bin (\d+) (minute|hour)s?\b/i.exec(message);
  if (after) return new Date(now.getTime() + Number(after[1]) * (after[2]!.toLowerCase() === "hour" ? 60 : 1) * MINUTE_MS);
  // A clock time today in local time, or tomorrow when it has passed.
  const clock = /\b(?:at|after|resets? at)\s+(\d{1,2}):(\d{2})\s*(am|pm)?\b/i.exec(message);
  if (!clock) return null;
  let hours = Number(clock[1]);
  const minutes = Number(clock[2]);
  const half = clock[3]?.toLowerCase();
  if (half === "pm" && hours < 12) hours += 12;
  if (half === "am" && hours === 12) hours = 0;
  if (hours > 23 || minutes > 59) return null;
  const at = new Date(now);
  at.setHours(hours, minutes, 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at;
}
