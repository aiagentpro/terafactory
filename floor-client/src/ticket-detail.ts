// A waiting ticket's description as the Backlog and its story page show it:
// the story in paragraphs, labelled lines and lists, what it assumes, its
// acceptance criteria each with the check that proves it, and the lines the
// factory reads (parent, epic, files, blockers), from the text a tracker, a
// plan or setup's findings wrote. Wrapped lines of one paragraph join.

/** Lines the factory writes for itself, read beside the story rather than as part of it. */
export const META_LINE = /^(Parent|Epic|Files|Blocked by|Depends on|Labels):\s*/i;
const CRITERION = /^([A-Za-z0-9][\w.-]*-AC[\w.-]*):\s*(.+)$/;
// A finding's single criterion, as setup writes it.
const ACCEPTANCE = /^Acceptance(?: criteria)?:\s*(.+)$/i;
const CHECK = /\s*\(check:\s*([^)]+)\)\.?\s*$/;
const ASSUMED = /^Assumed:\s*/i;
const BULLET = /^[-*•]\s+(.+)$/;
// "Evidence:" alone heads the list under it; "Proposed fix (repo_change): …" is a labelled paragraph.
const HEADING = /^([A-Z][A-Za-z0-9 ()_/-]{0,40}):$/;
const LABELLED = /^([A-Z][A-Za-z0-9 ()_/-]{0,40}):\s+(.+)$/;
// A line that cites a file in the repository, at a line when it says one: "app/batch/IMPORT.job:22: …".
const FILE_REF = /^([\w.-]+(?:\/[\w.-]+)*\.[A-Za-z0-9]+)(?::(\d+))?:\s/;

export type StoryBlock =
  | { readonly kind: "para"; readonly label: string | null; readonly text: string }
  | { readonly kind: "list"; readonly label: string | null; readonly items: readonly string[] };

export interface TicketSections {
  /** The story, as paragraphs, labelled lines and lists. */
  readonly story: readonly StoryBlock[];
  readonly assumed: string | null;
  /** Each criterion with its id when it has one; a finding's Acceptance line has none. */
  readonly criteria: readonly { readonly id: string | null; readonly text: string; readonly check: string | null }[];
  /** The factory's own lines, by name: Parent, Epic, Files, Blocked by, Depends on, Labels. */
  readonly meta: readonly { readonly name: string; readonly value: string }[];
}

/** `description` split into its story, assumptions, criteria and the factory's lines. */
export function ticketSections(description: string | null): TicketSections {
  const story: StoryBlock[] = [];
  const criteria: { id: string | null; text: string; check: string | null }[] = [];
  const meta: { name: string; value: string }[] = [];
  let assumed: string | null = null;
  // Where a wrapped line continues: a paragraph, a list (just headed, or its last item), the assumption, or the last criterion.
  let into: "para" | "heading" | "list" | "assumed" | "criterion" | null = null;
  const criterion = (id: string | null, text: string): void => {
    const check = CHECK.exec(text);
    criteria.push({ id, text: check ? text.slice(0, check.index).trim() : text, check: check ? check[1]!.trim() : null });
  };
  for (const raw of (description ?? "").split("\n")) {
    const line = raw.trim();
    if (line === "") { into = null; continue; }
    const last = story.at(-1);
    const m = META_LINE.exec(line);
    const c = CRITERION.exec(line);
    const a = ACCEPTANCE.exec(line);
    const b = BULLET.exec(line);
    const h = HEADING.exec(line);
    const l = LABELLED.exec(line);
    if (m) {
      meta.push({ name: m[1]!.replace(/^\w/, (x) => x.toUpperCase()), value: line.slice(m[0].length) });
      into = null;
    } else if (c || a) {
      criterion(c ? c[1]! : null, c ? c[2]! : a![1]!);
      into = "criterion";
    } else if (ASSUMED.test(line)) {
      assumed = line.replace(ASSUMED, "");
      into = "assumed";
    } else if (b && last?.kind === "list" && (into === "heading" || into === "list")) {
      story[story.length - 1] = { ...last, items: [...last.items, b[1]!] };
      into = "list";
    } else if (b) {
      story.push({ kind: "list", label: null, items: [b[1]!] });
      into = "list";
    } else if (h) {
      story.push({ kind: "list", label: h[1]!, items: [] });
      into = "heading";
    } else if (into === "heading" && last?.kind === "list") {
      // A heading followed by text, not a list: it labels that text.
      story[story.length - 1] = { kind: "para", label: last.label, text: line };
      into = "para";
    } else if (l) {
      story.push({ kind: "para", label: l[1]!, text: l[2]! });
      into = "para";
    } else if (into === "assumed") assumed = `${assumed} ${line}`;
    else if (into === "criterion") {
      const lastC = criteria.at(-1)!;
      criteria[criteria.length - 1] = { ...lastC, text: `${lastC.text} ${line}` };
    } else if (into === "list" && last?.kind === "list") story[story.length - 1] = { ...last, items: [...last.items.slice(0, -1), `${last.items.at(-1)} ${line}`] };
    else if (into === "para" && last?.kind === "para") story[story.length - 1] = { ...last, text: `${last.text} ${line}` };
    else {
      story.push({ kind: "para", label: null, text: line });
      into = "para";
    }
  }
  // A heading with nothing under it says nothing.
  return { story: story.filter((s) => s.kind === "para" || s.items.length > 0), assumed, criteria, meta };
}

/** The file (and line) a line of evidence cites, so the page can open it; null when it cites none. */
export function fileRef(text: string): { readonly path: string; readonly line: number | null; readonly rest: string } | null {
  const m = FILE_REF.exec(text);
  if (!m || !m[1]!.includes("/")) return null;
  return { path: m[1]!, line: m[2] ? Number(m[2]) : null, rest: text.slice(m[0].length) };
}
