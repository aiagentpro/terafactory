// The text of a requirements document given to Ask (ADR-111): Markdown and
// plain text as they are, a Word document's paragraphs read from its XML, a
// PDF's text read with pdf.js (unpdf). Only the text is kept; the file itself
// is never stored. A document with no text to read (a scanned PDF, an image)
// is refused with why, not attached empty.

import { inflateRawSync } from "node:zlib";
import { extractText, getDocumentProxy } from "unpdf";
import { ControlError } from "./control.ts";

/** A Word or PDF file larger than this is a library, not a brief: past it, attach the part that matters. */
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
/** A Word document's XML unpacked past this is not a brief either, and stops a zip bomb. */
const MAX_DOCX_XML_BYTES = 50 * 1024 * 1024;
/** The file names Ask reads: Markdown, plain text, Word (.docx) and PDF. */
export const DOCUMENT_FILE = /\.(md|markdown|txt|docx|pdf)$/i;
const BINARY_DOCUMENT = /\.(docx|pdf)$/i;
// The zip records a Word document is made of (APPNOTE 4.3.7, 4.3.12, 4.3.16).
const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN_BYTES = 22;
const EOCD_MAX_COMMENT = 0xffff;
const DOCX_BODY = "word/document.xml";

/** Whether `name` is a file Ask reads as bytes (Word, PDF) rather than as text. */
export const isBinaryDocument = (name: string): boolean => BINARY_DOCUMENT.test(name);

function unreadable(name: string, why: string): ControlError {
  return new ControlError(`${name} could not be read: ${why}`, "control.bad_criterion");
}

/** One entry of a zip archive, stored or deflated; undefined when the archive does not hold it. */
function zipEntry(zip: Buffer, wanted: string, name: string): Buffer | undefined {
  const from = Math.max(0, zip.length - EOCD_MIN_BYTES - EOCD_MAX_COMMENT);
  let eocd = -1;
  for (let i = zip.length - EOCD_MIN_BYTES; i >= from; i--) if (zip.readUInt32LE(i) === EOCD_SIGNATURE) { eocd = i; break; }
  if (eocd < 0) throw unreadable(name, "it is not a Word document (.docx); an older .doc must be saved as .docx first");
  const entries = zip.readUInt16LE(eocd + 10);
  let at = zip.readUInt32LE(eocd + 16);
  for (let n = 0; n < entries && at + 46 <= zip.length; n++) {
    if (zip.readUInt32LE(at) !== CENTRAL_SIGNATURE) break;
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const extra = zip.readUInt16LE(at + 30);
    const comment = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const entryName = zip.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    if (entryName === wanted) {
      if (zip.readUInt32LE(local) !== LOCAL_SIGNATURE) throw unreadable(name, "the file is damaged");
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + size);
      if (method === 0) return data;
      if (method !== 8) throw unreadable(name, "it is compressed in a way Word does not use");
      try {
        return inflateRawSync(data, { maxOutputLength: MAX_DOCX_XML_BYTES });
      } catch {
        // Damaged, or larger than any brief: either way there is nothing to read.
        throw unreadable(name, "the file is damaged or too large to read");
      }
    }
    at += 46 + nameLength + extra + comment;
  }
  return undefined;
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
const unescapeXml = (s: string): string => s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, e: string) =>
  e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e.toLowerCase()]!);

/** A Word document's paragraphs, one per line, tabs and breaks kept. */
function docxText(bytes: Buffer, name: string): string {
  const xml = zipEntry(bytes, DOCX_BODY, name);
  if (!xml) throw unreadable(name, "it is not a Word document (.docx)");
  return xml.toString("utf8")
    .split(/<\/w:p>/)
    .map((p) => p.replace(/<w:tab\/>/g, "\t").replace(/<w:(br|cr)\/>/g, "\n").replace(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<[^>]+>/g, (_, t: string | undefined) => (t === undefined ? "" : unescapeXml(t))))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function pdfText(bytes: Buffer, name: string): Promise<string> {
  try {
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const { text } = await extractText(pdf, { mergePages: true });
    return text.trim();
  } catch {
    // Damaged, encrypted or not a PDF at all: the person is told, nothing is attached.
    throw unreadable(name, "it is not a PDF this can read (damaged, or protected with a password)");
  }
}

/**
 * The text of the document `name` holding `bytes`. Throws ControlError for a
 * file type Ask does not read, a file over MAX_DOCUMENT_BYTES, a damaged one,
 * or one with no text in it.
 */
export async function documentText(name: string, bytes: Buffer): Promise<string> {
  if (!DOCUMENT_FILE.test(name)) throw new ControlError("attach a Word document (.docx), a PDF, Markdown or plain text", "control.bad_criterion");
  if (bytes.length > MAX_DOCUMENT_BYTES) throw new ControlError(`a document is at most ${MAX_DOCUMENT_BYTES / (1024 * 1024)} MB: attach the part that matters`, "control.bad_criterion");
  const text = /\.docx$/i.test(name) ? docxText(bytes, name) : /\.pdf$/i.test(name) ? await pdfText(bytes, name) : bytes.toString("utf8");
  if (text.trim() === "") throw unreadable(name, /\.pdf$/i.test(name) ? "it has no text in it, as a scanned PDF has none: attach a PDF with text, or the document it was made from" : "it has no text in it");
  return text;
}
