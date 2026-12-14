// Where a new product's plan goes (FR-GREEN-02, ADR-105 §3,
// ADR-109): the factory's planning unit writes a unit plan, as an oversized
// ticket does, but its stories are the team's work, so they go to the
// project's own tracker under the epics the plan names (one named for the
// product when it names none) and every one waits in its backlog. None is
// started: the Product Owner approves the plan by sending the walking
// skeleton, which every other story builds on.

import { AdapterError, callAdapter } from "../adapters/loader.ts";
import type { ChildTicketSink } from "./decompose.ts";

// One adapter call to create an epic; the loader's default budget.
const TRACKER_ADAPTER_TIMEOUT_MS = 60_000;

/** A plan's sink that also says which stories went under which epic. */
export interface ProductPlanSink extends ChildTicketSink {
  /** Each epic the plan named, with its stories' keys, in the order of their first story; empty when it named none. */
  epics(): readonly { readonly title: string; readonly keys: readonly string[] }[];
}

/** `base` with each story under its epic, made once on its first story by `epic` (null: the plan named none); nothing started. */
export function productPlanSink(base: ChildTicketSink, o: { readonly epic: (title: string | null) => Promise<string> }): ProductPlanSink {
  const made = new Map<string | null, Promise<string>>();
  const named = new Map<string, string[]>();
  return {
    async create(child) {
      const title = child.epic?.trim() || null;
      if (!made.has(title)) made.set(title, o.epic(title));
      const key = await base.create(child, await made.get(title)!);
      if (title) named.set(title, [...(named.get(title) ?? []), key]);
      return key;
    },
    link: (child, dependency) => base.link(child, dependency),
    epics: () => [...named].map(([title, keys]) => ({ title, keys })),
  };
}

/** Creates an epic of the product in the tracker; its key, or a typed failure the decomposition reports. */
export async function createEpic(o: { readonly trackerImpl: string; readonly projectKey: string; readonly title: string; readonly description: string; readonly repoRoot: string; readonly terafactoryRoot?: string; readonly env?: NodeJS.ProcessEnv }): Promise<string> {
  try {
    const r = await callAdapter({
      category: "tracker", impl: o.trackerImpl, fn: "tera_tracker_create_issue", args: [o.projectKey, "epic", o.title, o.description], repoRoot: o.repoRoot, timeoutMs: TRACKER_ADAPTER_TIMEOUT_MS,
      ...(o.env !== undefined ? { env: o.env } : {}), ...(o.terafactoryRoot !== undefined ? { terafactoryRoot: o.terafactoryRoot } : {}),
    });
    const parsed = r.parsed as { ok?: boolean; issue_key?: unknown; reason?: unknown } | undefined;
    if (parsed?.ok !== true || typeof parsed.issue_key !== "string") throw new Error(`the epic ${JSON.stringify(o.title)} was not created: ${String(parsed?.reason ?? "unparseable output")}`);
    return parsed.issue_key;
  } catch (err) {
    if (err instanceof AdapterError) throw new Error(`the epic ${JSON.stringify(o.title)} was not created: ${err.message}`);
    throw err;
  }
}
