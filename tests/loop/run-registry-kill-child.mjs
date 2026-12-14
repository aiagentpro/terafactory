// Kill-point fixture (W3-CORE-008). Creates a run and drives one unit
// through the full happy-path transition sequence, printing each state
// after it lands so the parent can correlate "last confirmed transition"
// with the file state after a SIGKILL. Never invoked directly — see
// tests/loop/run-registry.test.ts.
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";

const runDir = process.argv[2];
const registry = RunRegistry.create(runDir, "none:kill-test", { kind: "system", component: "intake" });
process.stdout.write("run.created\n");

const scheduler = { kind: "system", component: "scheduler" };
const certifier = { kind: "system", component: "certifier" };
const releaseService = { kind: "system", component: "release_service" };

const path = [
  ["planned", scheduler],
  ["building", scheduler],
  ["verifying", scheduler],
  ["certified", certifier],
  ["releasing", scheduler],
  ["released", releaseService],
];

function busySleep(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) { /* spin — gives the parent a real window to SIGKILL between transitions */ }
}

for (const [to, writer] of path) {
  registry.transitionUnit("u1", to, writer);
  process.stdout.write(`${to}\n`);
  busySleep(8);
}
