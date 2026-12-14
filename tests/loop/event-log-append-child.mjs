// Concurrent-append fixture for the event log's cross-process lock.
// Never invoked directly — see tests/loop/event-log.test.ts.
import { appendEvent } from "../../cli/src/loop/event-log.ts";

const [path, writerId, count, startAt] = process.argv.slice(2);
while (Date.now() < Number(startAt)) {
  /* spin to the shared start so appends genuinely interleave */
}
for (let i = 0; i < Number(count); i++) {
  appendEvent(path, {
    schema_version: 1,
    event_id: `${writerId}-${i}`,
    ts: new Date().toISOString(),
    trace_id: "t",
    run_id: "r",
    actor: { kind: "system", id: writerId },
    type: "intake.duplicate_ignored",
    payload: { source_key: "event:test:1" },
  });
}
