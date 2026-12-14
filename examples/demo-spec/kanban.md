# Reference backlog (tracker: none)

## Backlog
- [DEMO-2] Keep a local write queue that survives until the server acknowledges it #sync (p2)
  Implement FR-1 and the client half of FR-3 in src/queue.ts: enqueue
  operations (use createOperation from src/operation.ts), list them in
  client_timestamp order, and remove exactly the acknowledged operation ids.
  DEMO-2-AC1: given three enqueued operations, when the queue is listed, then they come back in client_timestamp order (check: command.test_unit::queue lists in timestamp order).
  DEMO-2-AC2: given an acknowledgement for some ids, when it is applied, then exactly those operations leave the queue (check: command.test_unit::queue removes acknowledged ids).
- [DEMO-3] Resolve conflicting offline edits field by field #sync (p2)
  Implement FR-5 in src/conflict.ts: last-writer-wins per field, the 5-minute
  delete grace window, and a conflict_log capped at 10 entries.
  DEMO-3-AC1: given two edits to different fields, when they are merged, then both edits survive (check: command.test_unit::merges fields independently).
  DEMO-3-AC2: given a delete and a later edit within 5 minutes, when they are merged, then the edit wins (check: command.test_unit::edit inside grace window wins).
  DEMO-3-AC3: given eleven conflicts, when they are logged, then the conflict_log keeps the latest 10 (check: command.test_unit::conflict log capped at 10).

## Ready
- [DEMO-1] Define the TODO item model and its validation #model (p1)
  Implement the item schema in PRD FR-7 in src/item.ts: a createItem function
  that fills defaults and a validateItem function.
  DEMO-1-AC1: given only a title, when createItem is called, then done is false, priority normal, revision 0 and the conflict_log empty (check: command.test_unit::createItem fills defaults).
  DEMO-1-AC2: given a title outside 1–500 characters or an unknown priority, when validateItem is called, then it is rejected (check: command.test_unit::validateItem rejects bad input).

## Done
