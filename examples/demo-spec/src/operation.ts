// A client write (PRD FR-1): every create, update or delete is recorded
// locally with its own operation id and a client timestamp before any
// network call, so the server can apply it once and in order.

import { randomUUID } from "node:crypto";

export type OperationKind = "create" | "update" | "delete";

export interface Operation {
  readonly operation_id: string;
  readonly user_id: string;
  readonly item_id: string;
  readonly kind: OperationKind;
  /** Epoch milliseconds on the client; the conflict rules order by it (FR-5). */
  readonly client_timestamp: number;
  readonly fields: Readonly<Record<string, unknown>>;
}

export interface OperationInput {
  readonly userId: string;
  readonly itemId: string;
  readonly kind: OperationKind;
  readonly fields?: Readonly<Record<string, unknown>>;
  /** Injected for tests; defaults to the wall clock. */
  readonly now?: () => number;
  readonly newId?: () => string;
}

/** Builds one operation; throws on an empty user or item id. */
export function createOperation(input: OperationInput): Operation {
  if (input.userId.trim() === "") throw new Error("userId is required");
  if (input.itemId.trim() === "") throw new Error("itemId is required");
  return {
    operation_id: (input.newId ?? randomUUID)(),
    user_id: input.userId,
    item_id: input.itemId,
    kind: input.kind,
    client_timestamp: (input.now ?? Date.now)(),
    fields: { ...(input.fields ?? {}) },
  };
}
