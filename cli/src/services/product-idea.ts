// A new product's idea, given when the project is started (ADR-108): kept with the project's settings on the platform, never in its
// repository (ADR-090), and planned into the backlog as soon as setup has
// written the project's policy, as "Describe the product" on its board
// would. Until then, and if planning it fails, the board offers it to send.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadConfig } from "../config/config-loader.ts";
import { managedFilePath, settingsDirFor } from "../config/managed-settings.ts";
import { terafactoryRoot } from "../adapters/loader.ts";
import { trackerConfigFrom } from "../loop/orchestrator.ts";
import { loadWorkflow } from "../loop/workflow.ts";
import { MAX_DESCRIPTION_CHARS, MIN_DESCRIPTION_CHARS, startProductPlan } from "./product-plan.ts";
import { withdraw } from "../loop/factory-queue.ts";

const IDEA_FILE = "product-idea.json";

export interface ProductIdea {
  readonly schema_version: 1;
  readonly description: string;
  readonly by: string;
  readonly at: string;
  /** The planning unit queued from it, once queued. */
  readonly planned_unit?: string;
}

export class ProductIdeaError extends Error {
  readonly failure_mode = "org.invalid";
}

/** Refuses an idea too short to plan from or too long for a brief, before any project is made for it. */
export function checkIdea(description: unknown): string | null {
  if (description === undefined || description === null) return null;
  if (typeof description !== "string") throw new ProductIdeaError("the idea is text");
  const text = description.trim();
  if (text === "") return null;
  if (text.length < MIN_DESCRIPTION_CHARS) throw new ProductIdeaError(`say what the product is for, who uses it and what it must do: ${MIN_DESCRIPTION_CHARS} characters at least, or leave it empty and describe it on the board`);
  if (text.length > MAX_DESCRIPTION_CHARS) throw new ProductIdeaError(`an idea is at most ${MAX_DESCRIPTION_CHARS} characters: put the rest in the repository as a document`);
  return text;
}

/** Keeps a project's idea in its settings folder on the platform (`orgs/<org>/settings/<slug>`). */
export function keepIdea(settingsDir: string, description: string, by: string, now: Date = new Date()): void {
  mkdirSync(settingsDir, { recursive: true });
  const idea: ProductIdea = { schema_version: 1, description, by, at: now.toISOString() };
  writeFileSync(join(settingsDir, IDEA_FILE), `${JSON.stringify(idea, null, 2)}\n`, { mode: 0o600 });
}

/** The idea kept for the project at `consumerRoot`, or null off the platform or when none was given. */
export function ideaOf(consumerRoot: string): ProductIdea | null {
  const dir = settingsDirFor(consumerRoot);
  const path = dir ? join(dir, IDEA_FILE) : null;
  if (!path || !existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as ProductIdea;
  } catch {
    // A torn file plans nothing: the board still offers to describe the product.
    return null;
  }
}

/**
 * Plans the project's kept idea once its setup has written the policy: one
 * planning unit queued, the line takes it once an agent is chosen. Returns
 * the unit, or null when there is no idea or it was planned already.
 */
export async function planKeptIdea(consumerRoot: string): Promise<string | null> {
  const idea = ideaOf(consumerRoot);
  if (!idea || idea.planned_unit) return null;
  const config = await loadConfig(consumerRoot, terafactoryRoot());
  const workflow = loadWorkflow(managedFilePath(consumerRoot, "WORKFLOW.md"));
  const started = startProductPlan(consumerRoot, { product: config.project.name, description: idea.description, ...(config.project.stack ? { stack: config.project.stack } : {}), activeState: trackerConfigFrom(workflow).active_states[0] ?? "Ready" });
  const dir = settingsDirFor(consumerRoot)!;
  writeFileSync(join(dir, IDEA_FILE), `${JSON.stringify({ ...idea, planned_unit: started.unit }, null, 2)}\n`, { mode: 0o600 });
  return started.unit;
}

/**
 * Replaces the kept idea while its plan is only queued: the queued planning
 * unit is withdrawn and the new words are queued in its place, since nothing
 * has read them yet. Throws ProductIdeaError when there is no kept idea, its
 * plan was taken already (`taken`), or the words do not fit a brief. Returns
 * the new planning unit.
 */
export async function redescribeIdea(consumerRoot: string, description: unknown, by: string, taken: (unit: string) => boolean, now: Date = new Date()): Promise<string> {
  const idea = ideaOf(consumerRoot);
  if (!idea) throw new ProductIdeaError("this project has no idea kept from when it was started: describe the product on its board");
  if (idea.planned_unit && taken(idea.planned_unit)) throw new ProductIdeaError(`${idea.planned_unit} is being planned already: change the plan when it is ready for review`);
  const text = checkIdea(description);
  if (text === null) throw new ProductIdeaError("say what the product is for, who uses it and what it must do");
  if (idea.planned_unit) withdraw(consumerRoot, idea.planned_unit);
  keepIdea(settingsDirFor(consumerRoot)!, text, by, now);
  return (await planKeptIdea(consumerRoot))!;
}
