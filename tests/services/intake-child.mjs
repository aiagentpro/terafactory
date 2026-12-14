// Concurrent-delivery fixture (W8-INTAKE-001). Waits until a shared start
// time so every child hits intake at once, then prints its IntakeResult.
// Never invoked directly — see tests/services/intake.test.ts.
import { intake } from "../../cli/src/services/intake.ts";

const [consumerRoot, sourceKey, deliveryId, startAt] = process.argv.slice(2);
while (Date.now() < Number(startAt)) {
  /* spin to the shared start so the deliveries genuinely race */
}
const result = intake({ consumerRoot, sourceKey, deliveryId });
process.stdout.write(JSON.stringify({ runId: result.runId, created: result.created }) + "\n");
