// Kill-point test fixture (W3-CORE-008). Writes strictly increasing
// sequence numbers to `path` via atomicWriteFileSync in a tight loop with
// a large payload, so a parent process has a realistic window to SIGKILL
// mid-write. Never invoked directly — see tests/loop/atomic-write.test.ts.
import { atomicWriteFileSync } from "../../cli/src/runtime/atomic-write.ts";

const path = process.argv[2];
const padding = "x".repeat(200_000);
let seq = 0;
while (true) {
  atomicWriteFileSync(path, JSON.stringify({ seq, padding }));
  process.stdout.write(`${seq}\n`);
  seq++;
}
