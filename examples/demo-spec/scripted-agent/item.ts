// The item schema (PRD FR-7): defaults on creation, validation at the edge.

export type Priority = "low" | "normal" | "high";
export const PRIORITIES: readonly Priority[] = ["low", "normal", "high"];
export const TITLE_MIN = 1;
export const TITLE_MAX = 500;

export interface ConflictEvent {
  readonly field: string;
  readonly resolved_at: number;
}

export interface Item {
  readonly id: string;
  readonly user_id: string;
  readonly title: string;
  readonly done: boolean;
  readonly priority: Priority;
  readonly created_at: number;
  readonly updated_at: number;
  readonly deleted: boolean;
  readonly deleted_at?: number;
  readonly revision: number;
  readonly conflict_log: readonly ConflictEvent[];
}

export interface ItemInput {
  readonly id: string;
  readonly userId: string;
  readonly title: string;
  readonly priority?: Priority;
  readonly now?: () => number;
}

/** Builds an item with the PRD defaults; the caller validates it. */
export function createItem(input: ItemInput): Item {
  const now = (input.now ?? Date.now)();
  return {
    id: input.id,
    user_id: input.userId,
    title: input.title,
    done: false,
    priority: input.priority ?? "normal",
    created_at: now,
    updated_at: now,
    deleted: false,
    revision: 0,
    conflict_log: [],
  };
}

/** Returns the reasons an item is invalid; an empty list means it is valid. */
export function validateItem(item: Item): string[] {
  const problems: string[] = [];
  if (item.title.length < TITLE_MIN || item.title.length > TITLE_MAX) problems.push(`title must be ${TITLE_MIN}–${TITLE_MAX} characters`);
  if (!PRIORITIES.includes(item.priority)) problems.push(`priority must be one of ${PRIORITIES.join(", ")}`);
  return problems;
}
