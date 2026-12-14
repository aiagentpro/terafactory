// A ticket's description read as its parts: the story in
// paragraphs, labelled lines and lists, what it assumes, each acceptance
// criterion with its check, and the factory's own lines. A line of evidence
// that cites a file opens it in Files, for a person who may read the code.

import { Fragment, type JSX } from "preact";

import { fileRef, type TicketSections } from "../ticket-detail.ts";
import { codeUrl } from "./GitPage.tsx";
import { Link } from "./Link.tsx";

// Shown in the page's or the row's own header, so not again among the factory's lines.
const SHOWN_ELSEWHERE = new Set(["Epic", "Labels"]);
const TICKET_LIST = new Set(["Blocked by", "Depends on"]);

export const ticketHref = (key: string): string => `/tickets/${encodeURIComponent(key)}`;
export const epicHref = (key: string): string => `/epics/${encodeURIComponent(key)}`;

/** Text with its `code` spans set as code, as a tracker or a plan writes them. */
function Inline({ text }: { text: string }): JSX.Element {
  return <>{text.split(/`([^`]+)`/).map((part, i) => (i % 2 === 1 ? <code key={i} class="story-code">{part}</code> : part))}</>;
}

/** One list item or paragraph, its cited file linked when the person may open Files. */
function Cited({ text, codeView }: { text: string; codeView: boolean }): JSX.Element {
  const ref = codeView ? fileRef(text) : null;
  if (!ref) return <Inline text={text} />;
  const slash = ref.path.lastIndexOf("/");
  return (
    <>
      <Link class="mono" href={codeUrl({ ref: "", dir: ref.path.slice(0, slash), file: ref.path })} title={`Open ${ref.path} in Files`}>{`${ref.path}${ref.line ? `:${ref.line}` : ""}`}</Link>
      {" "}<Inline text={ref.rest} />
    </>
  );
}

export function StoryBody({ s, codeView = false, heading = "h4" }: { s: TicketSections; /** Whether the person may read the code in Files (the Git view). */ codeView?: boolean; heading?: "h2" | "h4" }): JSX.Element {
  const H = heading;
  const meta = s.meta.filter((m) => !SHOWN_ELSEWHERE.has(m.name));
  return (
    <>
      {s.story.map((b, i) => b.kind === "para"
        ? <p key={i}>{b.label && <strong>{`${b.label}: `}</strong>}<Cited text={b.text} codeView={codeView} /></p>
        : (
          <div key={i} class="story-list">
            {b.label && <p class="story-list__label"><strong>{b.label}</strong></p>}
            <ul>{b.items.map((it, j) => <li key={j}><Cited text={it} codeView={codeView} /></li>)}</ul>
          </div>
        ))}
      {s.assumed && <p class="brow-detail__assumed"><strong>Assumed:</strong>{` ${s.assumed}`}</p>}
      {s.criteria.length > 0 && (
        <section aria-label="Acceptance criteria">
          <H class="story-body__h">{`Acceptance criteria (${s.criteria.length})`}</H>
          <ol class="brow-detail__criteria">
            {s.criteria.map((c, i) => <li key={c.id ?? i}>{c.id ? <span class="mono muted">{c.id}</span> : <span class="mono muted">{`AC${i + 1}`}</span>}<span><Inline text={c.text} /></span>{c.check && <span class="chip" title="The check that proves it">{c.check}</span>}</li>)}
          </ol>
        </section>
      )}
      {meta.length > 0 && (
        <dl class="brow-detail__meta">
          {meta.map((m) => (
            <div key={m.name}>
              <dt>{m.name}</dt>
              <dd class={m.name === "Files" ? "mono" : undefined}>
                {TICKET_LIST.has(m.name)
                  ? m.value.split(/,\s*/).map((k, i) => <Fragment key={k}>{i > 0 && ", "}<Link class="mono" href={ticketHref(k)}>{k}</Link></Fragment>)
                  : m.value}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </>
  );
}
