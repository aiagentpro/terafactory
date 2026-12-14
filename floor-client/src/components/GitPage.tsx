// The Git view (docs/design.md §13.7 Git, FR-PROV-02; canvas "Git"): the
// default branch and its sync state, the merge queue flowing into it, and
// four columns: branches (default, release, units being built, remotes),
// commits with a graph line and the proof behind each, the selected
// commit with its diff, and its changed-file tree. Read-only today; git
// controls, if any, arrive as Improvement-epic stories (ADR-063).

import { OpenPr } from "./OpenPr.tsx";
import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { fetchCommit, fetchGit, type CommitResult, type GitView, type Proof } from "../api.ts";
import { AgentBadge, TicketKey } from "./Board.tsx";
import { Link } from "./Link.tsx";
import { CodeBrowser, type CodeLocation } from "./CodeBrowser.tsx";
import { REDACTED } from "../../../cli/src/harness/redaction.ts";

/** A person whose name matched a stored credential was redacted in the event log; say that plainly. */
function personName(name: string): string {
  return name === REDACTED ? "a person (name withheld: it matches a stored credential)" : name;
}

const QUEUE_WORD = { queued: "Waiting", rebased: "Checks running" } as const;

export function proofLabel(p: Proof): { readonly word: string; readonly tone: "pass" | "wait" | "stop" | "none" } {
  switch (p.kind) {
    case "certified": return { word: `Certified ${p.certificate_id}`, tone: "pass" };
    case "self_certified": return { word: sentence(p.label), tone: "wait" };
    case "inspected": return { word: sentence(p.label), tone: "pass" };
    case "held": return { word: "Held", tone: "stop" };
    case "first_change": return { word: "First change, not certified", tone: "wait" };
    case "partial": return { word: "Partial record", tone: "wait" };
    case "no_agent": return { word: "No agent", tone: "none" };
  }
}

/** label.ts wording starts lower-case for use mid-sentence; a badge starts with a capital. */
function sentence(label: string): string {
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function ProofBadge({ proof }: { proof: Proof }): JSX.Element {
  const p = proofLabel(proof);
  const glyph = p.tone === "pass" ? "✓ " : p.tone === "stop" ? "✕ " : "";
  return <span class={`pill pill--${p.tone}`}>{glyph}{p.word}</span>;
}

export function age(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 129_600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86_400)}d ago`;
}

function PersonBadge({ name }: { name: string }): JSX.Element {
  return <span class="person-badge" aria-hidden="true">{name.slice(0, 1).toUpperCase()}</span>;
}

/** One file's part of a patch, by its `diff --git a/<path> b/<path>` header. */
export function filePatch(patch: string, path: string): string {
  const parts = patch.split(/^(?=diff --git )/m);
  return parts.find((p) => p.startsWith(`diff --git a/${path} `) || p.includes(` b/${path}\n`)) ?? "";
}

/** Changed files as a tree: each directory once, then its files indented under it. */
export function fileTree(files: readonly { readonly path: string; readonly added: number | null; readonly removed: number | null }[]): { readonly label: string; readonly depth: number; readonly file?: (typeof files)[number] }[] {
  const out: { label: string; depth: number; file?: (typeof files)[number] }[] = [];
  const seen = new Set<string>();
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const parts = f.path.split("/");
    for (let i = 0; i < parts.length - 1; i++) {
      const dir = parts.slice(0, i + 1).join("/");
      if (!seen.has(dir)) {
        seen.add(dir);
        out.push({ label: parts[i]!, depth: i });
      }
    }
    out.push({ label: parts.at(-1)!, depth: parts.length - 1, file: f });
  }
  return out;
}

function PatchLines({ patch }: { patch: string }): JSX.Element {
  return <pre class="diff">{patch.split("\n").map((l, i) => <span key={i} class={l.startsWith("+") && !l.startsWith("+++") ? "diff__add" : l.startsWith("-") && !l.startsWith("---") ? "diff__del" : l.startsWith("@@") ? "diff__hunk" : ""}>{`${l}\n`}</span>)}</pre>;
}

/** The selected commit: who made it, what proved it, and the diff of the file chosen in the tree. */
export function CommitPanel({ result, file = null, onBrowse }: { result: CommitResult | null; file?: string | null; onBrowse?: (sha: string, path: string | null) => void }): JSX.Element {
  if (result === null) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading the commit" />;
  if (result.kind !== "ok") return <p class="empty-note">{result.kind === "denied" ? "Hidden for your role." : result.kind === "missing" ? "This commit is not in the repository." : `The commit could not load: ${result.detail}.`}</p>;
  const d = result.detail;
  const who = d.author.kind === "agent" ? d.author.agent : d.author.name;
  const passed = d.checks === null ? (d.unit_id ? "checks hidden for your role" : null) : d.checks.length === 0 ? null : `${d.checks.filter((c) => c.outcome === "PASS").length} of ${d.checks.length} checks passed`;
  const people = d.people ? [d.people.requester ? `asked by ${personName(d.people.requester)}` : null, ...d.people.assignees.map((a) => `assigned to ${personName(a)}`)].filter(Boolean).join(", ") || "no people involved" : null;
  const line = [d.policy_digest ? `Policy ${d.policy_digest.replace(/^sha256:/, "").slice(0, 7)}` : null, passed, people].filter(Boolean).join(", ");
  const certId = "certificate_id" in d.proof ? d.proof.certificate_id : null;
  const shownFile = d.diff.status === "available" ? file ?? d.diff.files[0]?.path ?? null : null;
  return (
    <section class="commit" aria-labelledby="commit-title">
      <h2 id="commit-title">{d.subject}{d.unit_id && !d.subject.includes(d.unit_id) ? ` (${d.unit_id})` : ""}</h2>
      <p class="commit__line">
        {d.author.kind === "agent" ? <AgentBadge agent={d.author.agent} /> : <PersonBadge name={d.author.name} />}
        <span>{d.author.kind === "agent" ? `${who} via terafactory` : who}</span>
        <span class="mono muted">{d.sha.slice(0, 7)}</span>
        {certId ? <Link class={`pill pill--${proofLabel(d.proof).tone}`} href={`/records/${encodeURIComponent(certId)}`}>{proofLabel(d.proof).word}</Link> : <ProofBadge proof={d.proof} />}
        {line && <span class="muted">{line}</span>}
      </p>
      {d.unit_id && <p class="view__note"><TicketKey unitId={d.unit_id} source={d.source ?? null} url={d.ticket_url} />{" "}<Link href={`/units/${encodeURIComponent(d.unit_id)}`}>Open the unit</Link>{d.attempts !== null ? `, ${d.attempts} ${d.attempts === 1 ? "attempt" : "attempts"}` : ""}{d.pr && <>{", "}<OpenPr number={d.pr.number} url={d.pr.url} /></>}</p>}
      {onBrowse && d.diff.status === "available" && <p class="view__note"><button type="button" class="link-button" onClick={() => onBrowse(d.sha, null)}>Browse the code at this commit</button></p>}
      {d.diff.status !== "available" ? <p class="empty-note">{d.diff.status === "withheld" ? "Diff hidden for your role." : "Diff not recorded here."}</p> : (
        <div class="commit__diff">
          {shownFile && (
            <div class="commit__file">
              <span class="mono">{shownFile}</span>
              {(() => {
                const f = d.diff.files.find((x) => x.path === shownFile);
                return f ? <span><span class="diff__plus">{`+${f.added ?? "?"}`}</span> <span class="diff__minus">{`−${f.removed ?? "?"}`}</span></span> : null;
              })()}
              {onBrowse && <button type="button" class="link-button commit__whole" onClick={() => onBrowse(d.sha, shownFile)}>Whole file</button>}
            </div>
          )}
          <PatchLines patch={shownFile ? filePatch(d.diff.patch, shownFile) || d.diff.patch : d.diff.patch} />
          {d.diff.truncated && <p class="empty-note">The patch is longer than the page shows; the file list is complete.</p>}
        </div>
      )}
    </section>
  );
}

function FileTree({ result, file, onFile }: { result: CommitResult | null; file: string | null; onFile: (path: string) => void }): JSX.Element {
  if (result?.kind !== "ok" || result.detail.diff.status !== "available") return <p class="empty-note">{result?.kind === "ok" && result.detail.diff.status === "withheld" ? "Files hidden for your role." : "No files to show."}</p>;
  const files = result.detail.diff.files;
  const selected = file ?? files[0]?.path ?? null;
  return (
    <>
      <p class="git-col__title">{`${files.length} ${files.length === 1 ? "file" : "files"} changed`}</p>
      <ul class="file-tree">
        {fileTree(files).map((n) => (
          <li key={`${n.depth}-${n.file?.path ?? n.label}`} style={{ paddingLeft: `${n.depth * 12}px` }}>
            {n.file ? (
              <button type="button" class="file-tree__file" aria-pressed={n.file.path === selected} onClick={() => onFile(n.file!.path)}>
                <span class="mono">{n.label}</span>
                <span class="file-tree__count"><span class="diff__plus">{n.file.added === null ? "binary" : `+${n.file.added}`}</span> <span class="diff__minus">{n.file.removed ? `−${n.file.removed}` : ""}</span></span>
              </button>
            ) : <span class="file-tree__dir">{n.label}</span>}
          </li>
        ))}
      </ul>
    </>
  );
}

export function GitBody({ git, now, selected, onSelect, commit, file = null, onFile = () => undefined, project = null, code = null, onCode = () => undefined }: {
  git: GitView; now: number; selected: string | null; onSelect: (sha: string) => void; commit: CommitResult | null; file?: string | null; onFile?: (path: string) => void; project?: string | null;
  /** Where Files is open, or null on Commits (ADR-114). */
  code?: CodeLocation | null; onCode?: (at: CodeLocation | null) => void;
}): JSX.Element {
  const s = git.summary;
  const sync = s.sync === null ? "No upstream" : s.sync.ahead === 0 && s.sync.behind === 0 ? `In sync with ${s.sync.upstream}` : `${s.sync.ahead} ahead, ${s.sync.behind} behind ${s.sync.upstream}`;
  const units = git.branches.filter((b) => b.kind === "unit");
  return (
    <section class="gitv" aria-labelledby="git-title">
      <header class="gitv__head">
        <h1 id="git-title" class="visually-hidden">Git</h1>
        {project && <span class="topbar__project">{project}</span>}
        <span class="branch-pill mono">{s.branch}</span>
        <span class="muted">{sync}</span>
        <span class="strip__spacer" />
        <span class="muted">{`${s.worktrees} ${s.worktrees === 1 ? "worktree" : "worktrees"} open, all under .terafactory/runtime/worktrees`}</span>
      </header>
      <section class="gitv__queue" aria-labelledby="queue-title">
        <h2 id="queue-title">Merge queue</h2>
        <span class="muted">Each change is checked again on the merged result before it lands</span>
        <span class="strip__spacer" />
        {git.merge_queue.length === 0 ? <span class="empty-note">Nothing is queued to merge.</span> : (
          <ol class="queue__flow">
            {git.merge_queue.map((q) => (
              <li key={q.unit_id} class={`queue__item queue__item--${q.state}`}>
                <Link class="mono" href={`/units/${encodeURIComponent(q.unit_id)}`}>{q.unit_id}</Link>
                <span class="queue__state">{QUEUE_WORD[q.state]}</span>
                <span class="queue__arrow" aria-hidden="true">→</span>
              </li>
            ))}
            <li class="queue__target mono">{s.branch}</li>
          </ol>
        )}
      </section>
      <div class="tabs gitv__tabs" role="tablist" aria-label="Git">
        <button type="button" role="tab" aria-selected={code === null} onClick={() => onCode(null)}>Commits</button>
        <button type="button" role="tab" aria-selected={code !== null} onClick={() => onCode({ ref: s.branch, dir: "", file: null })}>Files</button>
      </div>
      {code !== null ? <CodeBrowser at={code} branches={git.branches.map((b) => b.name)} defaultBranch={s.branch} onGo={onCode} /> : <div class="gitv__cols">
        <nav class="git-col git-col--branches" aria-label="Branches">
          <p class="git-col__title">Branches</p>
          <ul class="branch-list">
            {git.branches.filter((b) => b.kind !== "unit").map((b) => (
              <li key={b.name} class={`branch branch--${b.kind}`}><span class="mono">{b.name}</span>{b.kind === "default" && <span class="branch__tag">HEAD</span>}</li>
            ))}
          </ul>
          <p class="git-col__title">Units being built</p>
          {units.length === 0 ? <p class="empty-note">No unit branch you may see.</p> : (
            <ul class="branch-list">
              {units.map((b) => (
                <li key={b.name} class="branch branch--unit">
                  {b.agent ? <AgentBadge agent={b.agent} size={22} /> : <span class="person-badge" aria-hidden="true">?</span>}
                  <span class="branch__text">
                    <Link class="mono" href={`/units/${encodeURIComponent(b.unit_id!)}`}>{b.name}</Link>
                    <span class="muted">{`${b.agent ?? "no agent yet"}, attempt ${b.attempts ?? 0}${b.worktree ? "" : ", no open worktree"}`}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p class="git-col__title">Remotes</p>
          {git.remotes.length === 0 ? <p class="empty-note">No remote branches.</p> : <ul class="branch-list">{git.remotes.map((r) => <li key={r.name} class="branch"><span class="mono">{r.name}</span></li>)}</ul>}
        </nav>
        <section class="git-col git-col--commits" aria-labelledby="commits-title">
          <p class="git-col__title git-col__title--split"><span id="commits-title">{`Commits on ${s.branch} and unit branches`}</span><span>Made by</span></p>
          {git.commits.length === 0 ? <p class="empty-note">No commits you may see yet.</p> : (
            <ul class="commit-list">
              {git.commits.map((c) => (
                <li key={c.sha}>
                  <button type="button" class="commit-row" aria-pressed={c.sha === selected} onClick={() => onSelect(c.sha)}>
                    <span class="commit-row__graph" aria-hidden="true"><span class={`commit-row__node commit-row__node--${proofLabel(c.proof).tone}`} /></span>
                    {c.author.kind === "agent" ? <AgentBadge agent={c.author.agent} size={24} /> : <PersonBadge name={c.author.name} />}
                    <span class="commit-row__text">
                      <span><strong>{c.author.kind === "agent" ? c.author.agent : c.author.name}</strong> <span class="muted">{age(c.at, now)}</span></span>
                      <span class="commit-row__subject"><span class="mono muted">{c.sha.slice(0, 7)}</span> {c.subject}</span>
                    </span>
                    <ProofBadge proof={c.proof} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {git.truncated && <p class="view__note">Older commits are in git log.</p>}
        </section>
        <section class="git-col git-col--detail" aria-label="Selected commit">
          {selected ? <CommitPanel result={commit} file={file} onBrowse={(sha, path) => onCode({ ref: sha, dir: path ? path.split("/").slice(0, -1).join("/") : "", file: path })} /> : <p class="empty-note">Choose a commit to see who made it, what proved it and its diff.</p>}
        </section>
        <aside class="git-col git-col--files" aria-label="Changed files">
          {selected ? <FileTree result={commit} file={file} onFile={onFile} /> : <p class="empty-note">No commit chosen.</p>}
        </aside>
      </div>}
    </section>
  );
}

/** Files' place in the address, so a link or a reload opens the same file. */
export function codeUrl(at: CodeLocation): string {
  const q = new URLSearchParams({ view: "files", ref: at.ref });
  if (at.dir) q.set("dir", at.dir);
  if (at.file) q.set("file", at.file);
  return `/git?${q.toString()}`;
}

/** Files' place read back from the address; an empty ref means the default branch. */
export function codeFromUrl(search: string): CodeLocation | null {
  const q = new URLSearchParams(search);
  return q.get("view") === "files" ? { ref: q.get("ref") ?? "", dir: q.get("dir") ?? "", file: q.get("file") } : null;
}

export function GitPage({ now, project = null }: { now: number; project?: string | null }): JSX.Element {
  const [git, setGit] = useState<Awaited<ReturnType<typeof fetchGit>> | null>(null);
  const [selected, setSelected] = useState<string | null>(() => new URLSearchParams(window.location.search).get("commit"));
  const [file, setFile] = useState<string | null>(null);
  const [commit, setCommit] = useState<CommitResult | null>(null);
  const [code, setCode] = useState<CodeLocation | null>(() => codeFromUrl(window.location.search));
  useEffect(() => {
    void fetchGit().then((g) => {
      setGit(g);
      // Open on the newest commit, as the design does, unless a link named one.
      if (g.kind === "ok" && selected === null && g.git.commits[0]) setSelected(g.git.commits[0].sha);
    });
  }, []);
  useEffect(() => {
    setCommit(null);
    setFile(null);
    if (selected) void fetchCommit(selected).then(setCommit);
  }, [selected]);
  const select = (sha: string): void => {
    window.history.replaceState(null, "", `/git?commit=${sha}`);
    setSelected(sha);
  };
  const go = (at: CodeLocation | null): void => {
    window.history.replaceState(null, "", at === null ? (selected ? `/git?commit=${selected}` : "/git") : codeUrl(at));
    setCode(at);
  };
  if (git === null) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading Git" />;
  if (git.kind !== "ok") return <p class="notice">{git.kind === "denied" ? "Your roles do not include this repository's history." : `Git could not load: ${git.detail}.`}</p>;
  return <GitBody git={git.git} now={now} selected={selected} onSelect={select} commit={commit} file={file} onFile={setFile} project={project} code={code === null || code.ref !== "" ? code : { ...code, ref: git.git.summary.branch }} onCode={go} />;
}
