// on the floor: Add work takes a description and acceptance
// criteria, each with the check and test that prove it; blank rows are left
// out, and the request carries exactly what was typed.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { renderToString } from "preact-render-to-string";

import { AddWork, NOTHING_ALLOWED, intakeRequest } from "../../floor-client/src/components/Controls.tsx";

const ALLOWED = { ...NOTHING_ALLOWED, add_work: true };
const row = (over: Partial<{ given: string; when: string; then: string; check: string; test: string }> = {}) => ({ given: "", when: "", then: "", check: "command.test_unit", test: "", ...over });

describe("Add work with acceptance criteria (KT-185)", () => {
  it("opens a form with the title, details and a criterion row that defaults to the check that reports each test", () => {
    const html = renderToString(<AddWork allowed={ALLOWED} entry="kanban" paused={false} initialOpen proofCheck="command.test_unit" />);
    assert.match(html, /role="dialog" aria-label="Add work"/);
    assert.match(html, /<label for="add-work-title">What to build<\/label>/);
    assert.match(html, /<label for="add-work-description">Details/);
    assert.match(html, /<legend>Acceptance criteria<\/legend>[\s\S]*Each is certified only when its check proves it/);
    for (const part of ["Given", "When", "Then", "check that proves it", "test name"]) assert.match(html, new RegExp(`aria-label="Criterion 1: ${part}"`));
    assert.match(html, /aria-label="Criterion 1: check that proves it" placeholder="The check that proves it, e.g. command.test" value="command.test_unit"/);
    assert.match(html, /Add a criterion/);
    assert.doesNotMatch(html, /Remove criterion 1/, "the only row cannot be removed");
    assert.match(renderToString(<AddWork allowed={ALLOWED} entry="tracker" paused={false} hint />), /assign it to terafactory in your tracker/);
    // With no check that reports each test, nothing is guessed: the person names the check.
    assert.match(renderToString(<AddWork allowed={ALLOWED} entry="kanban" paused={false} initialOpen />), /aria-label="Criterion 1: check that proves it" placeholder="The check that proves it, e.g. command.test" value\/>/);
  });

  it("builds the request from what was typed: blank rows left out, a test only when named", () => {
    assert.equal(intakeRequest("  ", "", [row()]), null, "no title, nothing to add");
    assert.deepEqual(intakeRequest(" Multiply ", "", [row()]), { kind: "intake", title: "Multiply" }, "a title alone");
    assert.deepEqual(intakeRequest("Multiply", " In src/add.js. ", [row({ given: "2 and 3", when: "multiply is called", then: "it returns 6", test: " multiplies " }), row({ given: "a", when: "b", then: "c" }), row()]), {
      kind: "intake", title: "Multiply", description: "In src/add.js.",
      criteria: [
        { given: "2 and 3", when: "multiply is called", then: "it returns 6", check: "command.test_unit", test: "multiplies" },
        { given: "a", when: "b", then: "c", check: "command.test_unit" },
      ],
    });
  });
});
