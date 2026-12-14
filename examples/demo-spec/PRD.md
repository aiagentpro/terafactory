# PRD: Local-first TODO Sync Engine

**Version:** 1.0  
**Status:** Ready for planning  
**Scope:** v1 — single user, two devices, no real-time collaboration

---

## Problem statement

A user works across two devices (laptop + phone). They keep TODO lists in
a native app on each device. When the devices are online they expect the
same list; when offline they expect to keep working without interruption.
Today they lose items or see duplicates after reconnecting. This PRD
defines a sync engine that eliminates that problem.

---

## Personas

| Persona | Description | Golden path |
|---|---|---|
| **Solo user** | Manages a personal TODO list across two devices. Non-technical. | ✓ |
| **Developer** | Integrates the sync engine into a web app via its API. Technical. | |

---

## Goals

1. Items created or modified on any device converge to a consistent state
   across all devices within 30 seconds of regaining network.
2. No item is ever silently lost — conflicts are resolved with a clear,
   auditable outcome.
3. A user with a single offline device can create and edit items without
   any server availability.

---

## Non-goals (v1)

- Real-time collaborative editing (two users on the same list simultaneously).
- End-to-end encryption (TLS in transit is sufficient for v1).
- Mobile native apps — web only.
- Multi-region or clustered server.
- Authentication — handled by an external auth layer; this engine receives
  a `user_id` from the caller.

---

## Functional requirements

### FR-1 — Local-first writes

The client must accept item creates, updates, and deletes without contacting
the server. Every write is appended to a local write queue with a
client-generated `operation_id` (UUID v4), a `user_id`, and a monotonic
client timestamp.

### FR-2 — Server-side authoritative store

The server maintains a per-user item set. Each item carries a server-assigned
`revision` counter (64-bit integer, monotonically increasing per user).
The server is the single source of truth for revision ordering.

### FR-3 — Push (client → server)

The client transmits its write queue to the server in a single batch POST.
The server applies each operation in `client_timestamp` order, assigns a
new `revision` for each applied write, and returns the new high-water-mark
revision. On success the client clears the transmitted operations from its
local queue.

Idempotency: operations with a duplicate `operation_id` are silently
acknowledged — not re-applied.

### FR-4 — Pull (server → client)

The client requests all changes since its `last_known_revision`. The server
returns items modified at `revision > last_known_revision`, bounded to 1000
items per response. If more items exist the response includes a
`next_revision_cursor` for pagination.

### FR-5 — Conflict resolution

Conflicts arise when two clients modify the same item while both offline.
Resolution rules (applied by the server during push):

- **Last-writer-wins per field**: the operation with the higher
  `client_timestamp` wins for each field independently.
- **Delete grace window**: an item-level delete loses to a non-delete update
  for the same item if the non-delete `client_timestamp` is within 5 minutes
  of the delete. Outside that window, the delete wins.
- Conflict outcomes are recorded in the item's `conflict_log` array
  (max 10 entries retained).

### FR-6 — Conflict telemetry

Every conflict resolution emits a structured log entry:

```json
{
  "trace_id": "<uuid>",
  "user_id": "<id>",
  "item_id": "<id>",
  "outcome": "last_writer_wins | delete_reverted | delete_applied",
  "winning_timestamp": 1234567890000,
  "losing_timestamp": 1234567880000
}
```

### FR-7 — Item schema

```
id            string     UUID v4, client-generated at creation
user_id       string     owner
title         string     1–500 characters
done          boolean    completion state
priority      "low"|"normal"|"high"
created_at    number     epoch ms, immutable
updated_at    number     epoch ms, set on every mutation
deleted       boolean    soft-delete flag
deleted_at    number     epoch ms, set when deleted = true
revision      number     server-assigned, 0 on unsynced items
conflict_log  array      last 10 conflict resolution events
```

### FR-8 — In-memory store with JSON export

For v1, the server stores items in memory (no external database). It exposes
a `exportSnapshot(): Record<userId, Item[]>` helper for testing and for
resuming after a server restart via `importSnapshot(data)`.

---

## Non-functional requirements

| # | Requirement | Target |
|---|---|---|
| NFR-1 | p95 latency for push and pull | ≤ 200 ms at 100 concurrent users |
| NFR-2 | Correctness: no item lost after online reconnect | 100% in integration tests |
| NFR-3 | Idempotent push: duplicate `operation_id` never double-applies | 100% |
| NFR-4 | TypeScript strict mode, zero `any` | CI enforced |
| NFR-5 | Unit test coverage on core logic | ≥ 85% line coverage |

---

## Acceptance criteria

### AC-1 — Offline write, online sync (golden path)

**Given** a client with 3 unsynced items in its write queue and no
connectivity,  
**When** the client comes online and calls push,  
**Then** all 3 items appear on the server within one push cycle, the
client's write queue is empty, and the client's `last_known_revision` is
updated.

### AC-2 — Last-writer-wins on concurrent edit

**Given** two clients both edit the `title` of the same item while offline
(Client A at T=100, Client B at T=200),  
**When** both clients push to the server,  
**Then** the server retains Client B's title (higher timestamp), records a
conflict_log entry with `outcome: last_writer_wins`, and both clients
receive the reconciled item on the next pull.

### AC-3 — Delete grace window — non-delete wins

**Given** Client A deletes an item at T=1000 and Client B updates the same
item's title at T=1240 (240 seconds later, within the 5-minute window),  
**When** both clients push,  
**Then** the item is NOT deleted, the title update is applied, and
`outcome: delete_reverted` is logged.

### AC-4 — Delete grace window — delete wins after expiry

**Given** Client A deletes an item at T=1000 and Client B updates the same
item at T=1400 (400 seconds later, outside the 5-minute window),  
**When** both clients push,  
**Then** the item remains deleted and `outcome: delete_applied` is logged.

### AC-5 — Idempotent push

**Given** a push succeeds but the client crashes before clearing its queue,  
**When** the client retries the same push with the same `operation_id` values,  
**Then** the server acknowledges success without re-applying the operations
and the item state is identical to after the first push.

### AC-6 — Pagination on pull

**Given** the server has 2500 items modified since `last_known_revision`,  
**When** the client pulls,  
**Then** the response contains 1000 items and a `next_revision_cursor`, and
subsequent pulls using the cursor retrieve the remaining items in correct
revision order.

---

## Data model sketch

```
Client                          Server
───────────────────────         ───────────────────────
ItemStore                       UserStore
  items: Map<id, Item>            items: Map<userId, Map<id, Item>>
  writeQueue: Operation[]         revisionCounter: Map<userId, number>

Operation                       ConflictLog
  operation_id: string            trace_id: string
  user_id: string                 user_id: string
  item_id: string                 item_id: string
  type: create|update|delete      outcome: string
  payload: Partial<Item>          winning_timestamp: number
  client_timestamp: number        losing_timestamp: number
```

---

## Out of scope for this PRD

- HTTP transport layer (pure in-memory function calls in v1; HTTP adapter
  is a v2 concern)
- Authentication and authorisation
- Persistent storage / database (in-memory only, JSON export for tests)
- Multi-environment deployment
- Schema migrations (greenfield project)
