// Ask reads a requirements document's text (ADR-111): Markdown and plain
// text as they are, a Word document's paragraphs, and a PDF's text. A file
// it cannot read (an old .doc, a damaged or scanned PDF, an oversized one) is
// refused with why. Real files throughout: a .docx from the floor's own Word
// writer and PDFs from pdfkit.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import PDFDocument from "pdfkit";

import { documentText, isBinaryDocument, MAX_DOCUMENT_BYTES } from "../../cli/src/services/document-text.ts";
import { ControlError } from "../../cli/src/services/control.ts";
import { renderDocx } from "../helpers/docx.ts";

/** A PDF of `lines`, or with no text at all, as a scan is. */
function pdf(lines: readonly string[]): Promise<Buffer> {
  return new Promise((resolve) => {
    const d = new PDFDocument();
    const parts: Buffer[] = [];
    d.on("data", (c: Buffer) => parts.push(c));
    d.on("end", () => resolve(Buffer.concat(parts)));
    if (lines.length === 0) d.rect(50, 50, 200, 200).fill("#888888");
    for (const l of lines) d.text(l);
    d.end();
  });
}

const refused = (pattern: RegExp) => (e: unknown): boolean => e instanceof ControlError && pattern.test(e.message);

describe("the text of a document given to Ask", () => {
  it("reads a Word document's headings, paragraphs and lists, with their entities", async () => {
    const docx = renderDocx({ title: "Leads PRD", blocks: [
      { kind: "heading", level: 1, text: "Goals" },
      { kind: "para", runs: [{ text: "Salespeople get a weekly email of " }, { text: "new leads", bold: true }, { text: " & their stage." }] },
      { kind: "list", items: [[{ text: "Sent on Mondays" }], [{ text: "One per salesperson <owner>" }]] },
    ] });
    const text = await documentText("prd.docx", docx);
    assert.match(text, /Goals/);
    assert.match(text, /Salespeople get a weekly email of new leads & their stage\./, "runs of one paragraph join; entities read");
    assert.match(text, /Sent on Mondays\nOne per salesperson <owner>/, "one line per paragraph");
    assert.doesNotMatch(text, /<w:|w:val/, "no XML left");
  });

  it("reads a PDF's text, and refuses one with none, as a scan has", async () => {
    const text = await documentText("brief.PDF", await pdf(["A booking app for clinics.", "Patients book and cancel online."]));
    assert.match(text, /A booking app for clinics\.[\s\S]*Patients book and cancel online\./);
    await assert.rejects(documentText("scan.pdf", await pdf([])), refused(/no text in it, as a scanned PDF has none/));
  });

  it("reads Markdown and text as they are, and refuses what it cannot read", async () => {
    assert.equal(await documentText("notes.md", Buffer.from("# Notes\nKeep it simple.\n")), "# Notes\nKeep it simple.\n");
    await assert.rejects(documentText("old.doc", Buffer.from("\xd0\xcf\x11\xe0", "latin1")), refused(/attach a Word document \(\.docx\), a PDF, Markdown or plain text/));
    await assert.rejects(documentText("prd.docx", Buffer.from("not a zip at all")), refused(/an older \.doc must be saved as \.docx first/));
    await assert.rejects(documentText("brief.pdf", Buffer.from("%PDF-1.7 garbage")), refused(/not a PDF this can read/));
    await assert.rejects(documentText("big.pdf", Buffer.alloc(MAX_DOCUMENT_BYTES + 1)), refused(/at most 10 MB/));
    await assert.rejects(documentText("empty.txt", Buffer.from("  \n")), refused(/no text in it/));
    assert.deepEqual(["a.docx", "b.PDF", "c.md", "d.txt"].map(isBinaryDocument), [true, true, false, false]);
  });
});
