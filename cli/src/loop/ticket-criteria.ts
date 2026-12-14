// What a ticket says done means in its own words (ADR-068 D2): the
// criteria under its "Acceptance criteria" heading, and the worked examples
// they give (an input and the output it must produce). Both the criteria
// drafter and the inspector must carry them; these read them
// deterministically, so carrying them is checked, never taken on trust.

// "Acceptance criteria" as a heading, a bold label or a line of its own, as trackers render it.
const STATED_HEADING = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?\s*acceptance\s+criteria\s*(?:\*\*|__)?\s*:?\s*(?:\*\*|__)?\s*$/i;
// The next section: a markdown heading, a bold label, or a short line ending in a colon.
const SECTION_END = /^\s*(?:#{1,6}\s|(?:\*\*|__)[^*_]+(?:\*\*|__):?\s*$|[^.!?]{1,60}:\s*$)/;
const LIST_MARK = /^\s*(?:[-*•+]|\d+[.)]|\[[ xX]\])\s+/;

/**
 * The acceptance criteria a ticket states in its own words: each line under
 * an "Acceptance criteria" heading up to the next section, list marks
 * removed. Empty when the ticket has no such section.
 */
export function statedCriteria(description: string | null): string[] {
  const lines = (description ?? "").split("\n");
  const at = lines.findIndex((l) => STATED_HEADING.test(l));
  if (at === -1) return [];
  const stated: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (SECTION_END.test(line) && !LIST_MARK.test(line)) break;
    const text = line.replace(LIST_MARK, "").trim();
    if (text !== "") stated.push(text);
  }
  return stated;
}

// A literal a worked example names: a quoted string, a number, an array or object, or true/false/null.
const LITERAL = String.raw`"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|-?\d[\d,._]*\d|-?\d|\[[^\]]*\]|\{[^}]*\}|true|false|null`;
// What the example applies the change to: a call, or a quoted input.
const INPUT = String.raw`[A-Za-z_$][\w$.]*\([^()]*\)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'`;
const EXAMPLE = new RegExp(`(${INPUT})\\s+(?:is|returns|gives|parses to|equals)\\s+(${LITERAL})`, "g");

export interface WorkedExample {
  /** As the ticket writes it, e.g. `formatMoney(-500) is "-$5.00"`. */
  readonly text: string;
  readonly input: string;
  readonly expected: string;
}

/** The worked examples in `text`: `<call or quoted input> is|returns|gives|parses to|equals <literal>`. */
export function workedExamples(text: string): WorkedExample[] {
  return [...text.matchAll(EXAMPLE)].map((m) => ({ text: m[0], input: m[1]!, expected: m[2]! }));
}

// Whitespace and the kind of quote are how a test writes a value, not what the value is.
const normalise = (s: string): string => s.replace(/\s+/g, "").replace(/['"`]/g, '"');
const inner = (literal: string): string => (/^["']/.test(literal) ? literal.slice(1, -1) : literal);

/** True when `source` (a test or rule) uses the example's input and expected value, as the ticket writes them. */
export function usesExample(source: string, example: WorkedExample): boolean {
  const s = normalise(source);
  return s.includes(normalise(inner(example.input))) && s.includes(normalise(inner(example.expected)));
}
