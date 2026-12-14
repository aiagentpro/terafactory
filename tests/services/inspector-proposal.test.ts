// (FR-INSPECT-01, FR-STATION-01, ADR-065): Settings proposes an
// inspector from another vendor than the builder when one is ready, else a
// second session of the builder's agent, and says which independence the
// certificate will record. Nothing is turned on without the person's choice.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { buildersOf, expectedIndependence, proposeInspector } from "../../cli/src/services/inspector-proposal.ts";
import { determineIndependence } from "../../cli/src/certify/label.ts";

describe("the inspector Settings proposes (KT-248)", () => {
  it("proposes the other vendor's agent when Claude Code and Codex are both ready", () => {
    assert.deepEqual(proposeInspector(["claude-code"], ["claude-code", "codex"]), { harness: "codex", independence: "different_vendor" });
    assert.deepEqual(proposeInspector(["codex"], ["claude-code", "codex"]), { harness: "claude-code", independence: "different_vendor" });
  });

  it("proposes a second session of the one ready agent, and says the certificate will read different session", () => {
    assert.deepEqual(proposeInspector(["codex"], ["codex"]), { harness: "codex", independence: "different_session" });
    assert.equal(proposeInspector(["codex"], []), null, "nothing ready, nothing proposed");
  });

  it("never promises a different vendor it cannot show: an any-vendor agent, or a builder pool that includes the inspector's vendor", () => {
    assert.equal(expectedIndependence(["opencode"], "codex"), "different_session", "opencode's vendor is its model's, unknown here");
    assert.equal(expectedIndependence(buildersOf("auto", ["claude-code", "codex"]), "codex"), "different_session", "routing may build with codex too");
    assert.deepEqual(proposeInspector(buildersOf("auto", ["claude-code", "codex"]), ["claude-code", "codex", "kimi-code"]), { harness: "kimi-code", independence: "different_vendor" });
    assert.deepEqual(buildersOf("none", ["codex"]), []);
  });

  it("agrees with what the certificate records for the same pair", () => {
    const session = (agent: string, id: string) => ({ agent, session_id: id }) as never;
    for (const [builder, inspector] of [["claude-code", "codex"], ["codex", "codex"]] as const) {
      assert.equal(determineIndependence({ builder: session(builder, "b"), inspector: session(inspector, "i"), holdout: { station: "inspector" } }), expectedIndependence([builder], inspector));
    }
  });
});
