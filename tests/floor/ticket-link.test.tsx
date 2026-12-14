// FR-FLOOR-01: a unit links to its ticket in the tracker wherever the floor
// shows it, not only while the ticket waits in Backlog. Intake records the
// tracker's link, a poll backfills it for a run taken in before links were
// recorded, the read model carries it, and every surface draws it as a link
// separate from the link that opens the unit.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { intake, trackerSourceKey } from "../../cli/src/services/intake.ts";
import { registerSecretValues } from "../../cli/src/harness/redaction.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { eventsPath } from "../../cli/src/loop/run-registry.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { Card, TicketKey } from "../../floor-client/src/components/Board.tsx";
import { buildAjv, compileContract } from "../contracts/ajv-helper.ts";

const URL_A = "https://tracker.example.test/browse/DEMO-7";
const URL_B = "https://tracker.example.test/browse/NEW-7";
const ajv = buildAjv();
const SCHEMAS: Record<string, ReturnType<typeof compileContract>> = {
  "intake.received": compileContract(ajv, "events/intake-received.schema.yaml"),
  "intake.relationship_changed": compileContract(ajv, "events/intake-relationship-changed.schema.yaml"),
};

function withRoot(body: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "tera-ticket-link-"));
  try {
    body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The run's events, each payload checked against its schema. */
function events(runDir: string): { type: string; payload: Record<string, unknown> }[] {
  return readEventLog(eventsPath(runDir)).map((e) => {
    const validate = SCHEMAS[e.type];
    if (validate) assert.ok(validate(e.payload), `${e.type}: ${JSON.stringify(validate.errors)}`);
    return { type: e.type, payload: e.payload as Record<string, unknown> };
  });
}

const CARD = { unitId: "DEMO-7", source: "tracker:jira:DEMO-7", title: "Cache the lookup", tokens: 0, station: "Building" as const, agent: "codex", routing: null, inspector: null, attempts: 1, costUsd: 0, signed: false, certificateId: null, blockedBy: [], prNumber: null, halt: null, activity: null, agentOutput: [], planProgress: null, heldReasons: [], checks: [] };

describe("a unit links to its ticket wherever it is shown (FR-FLOOR-01)", () => {
  it("intake records the tracker's link, and the read model carries it to the run", () => {
    withRoot((root) => {
      const run = intake({ consumerRoot: root, sourceKey: trackerSourceKey("jira", "DEMO-7"), title: "Cache the lookup", url: URL_A });
      assert.equal(events(run.runDir).find((e) => e.type === "intake.received")!.payload.url, URL_A);
      const state = projectFactoryState(loadFactoryEvents(root), { now: new Date() });
      assert.equal(state.runs[run.runId]!.url, URL_A);
    });
  });

  it("a poll backfills the link for a run taken in without one, once, and records a moved ticket", () => {
    withRoot((root) => {
      const key = trackerSourceKey("jira", "DEMO-7");
      const run = intake({ consumerRoot: root, sourceKey: key, title: "Cache the lookup" });
      for (let pass = 0; pass < 3; pass++) intake({ consumerRoot: root, sourceKey: key, url: URL_A, repoll: true });
      const changed = events(run.runDir).filter((e) => e.type === "intake.relationship_changed");
      assert.equal(changed.length, 1, "the link is recorded once, then the poll is quiet");
      assert.equal(changed[0]!.payload.url, URL_A);
      intake({ consumerRoot: root, sourceKey: key, url: URL_B, repoll: true });
      const state = projectFactoryState(loadFactoryEvents(root), { now: new Date() });
      assert.equal(state.runs[run.runId]!.url, URL_B, "a ticket the tracker moved links to where it is now");
    });
  });

  it("keeps only a web address: anything else is not recorded as a link", () => {
    withRoot((root) => {
      const run = intake({ consumerRoot: root, sourceKey: trackerSourceKey("jira", "DEMO-8"), url: "javascript:alert(1)" });
      assert.equal("url" in events(run.runDir).find((e) => e.type === "intake.received")!.payload, false);
    });
  });

  it("never records a link a secret would be redacted out of, and a poll with one never fails (the tracker's address from .env)", () => {
    withRoot((root) => {
      // A secret carried in the link's path, e.g. a signed URL: the event would hold [REDACTED] and fail its schema.
      registerSecretValues(["s3cr3t-path-token-1234"]);
      const key = trackerSourceKey("jira", "DEMO-9");
      const run = intake({ consumerRoot: root, sourceKey: key, title: "x", url: "https://tracker.example.test/s3cr3t-path-token-1234/DEMO-9" });
      intake({ consumerRoot: root, sourceKey: key, url: "https://tracker.example.test/s3cr3t-path-token-1234/DEMO-9", repoll: true, relationship: { requester: "a", assignees: [] } });
      assert.equal(events(run.runDir).some((e) => "url" in e.payload), false);
      // The tracker's own address from .env is not a secret, so its links are kept.
      registerSecretValues(["https://tracker.example.test/"]);
      intake({ consumerRoot: root, sourceKey: key, url: URL_A.replace("DEMO-7", "DEMO-9"), repoll: true });
      assert.equal(events(run.runDir).filter((e) => e.type === "intake.relationship_changed").at(-1)?.payload["url"], "https://tracker.example.test/browse/DEMO-9");
    });
  });

  it("draws the ticket key as its own link to the tracker, beside the link that opens the unit, never inside it", () => {
    const html = renderToString(<Card card={{ ...CARD, ticketUrl: URL_A }} />);
    assert.match(html, /<a class="card__open" href="\/units\/DEMO-7">/);
    assert.match(html, new RegExp(`<a class="ticket-key ticket-key--link" href="${URL_A}" target="_blank" rel="noreferrer" title="Open DEMO-7 in Jira">DEMO-7`));
    assert.match(html, /open DEMO-7 in Jira, in a new tab/);
    const opened = html.indexOf('class="card__open"');
    assert.ok(html.indexOf("</a>", opened) < html.indexOf("ticket-key--link"), "the unit link closes before the ticket link opens");
    assert.doesNotMatch(html, /chip--link|>Jira</, "the key is the link; no separate tracker chip");
  });

  it("shows the key as plain text when no link was recorded or the link is not a web address", () => {
    assert.match(renderToString(<Card card={CARD} />), /<span class="ticket-key" title="From Jira">DEMO-7<\/span>/);
    assert.equal(renderToString(<TicketKey unitId="DEMO-7" source="tracker:jira:DEMO-7" url="javascript:alert(1)" />), '<span class="ticket-key" title="From Jira">DEMO-7</span>');
    assert.equal(renderToString(<TicketKey unitId="X" source={null} url={URL_A} />), '<span class="ticket-key">X</span>', "with no tracker, the key is still shown");
  });
});
