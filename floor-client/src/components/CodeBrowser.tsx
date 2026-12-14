// The Git page's Files (ADR-114, design.md §13.7 Git): the whole code at a
// branch or commit, read-only, one folder and one file at a time, and the
// download that takes it away. Every read is the server's, gated there.

import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { codeDownloadUrl, fetchCodeFile, fetchCodeTree, type CodeFile, type CodeResult, type CodeTree } from "../api.ts";

/** Where the reader is: a branch or commit, a folder in it, and the file open, if one is. */
export interface CodeLocation {
  readonly ref: string;
  readonly dir: string;
  readonly file: string | null;
}

const README = /^readme(\.(md|markdown|txt|rst))?$/i;

/** Bytes as a person reads them. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function refuse(kind: Exclude<CodeResult<unknown>["kind"], "ok">, what: string, detail: string): string {
  return kind === "denied" ? "Hidden for your role." : kind === "missing" ? `No ${what} here.` : `The ${what} could not load: ${detail}.`;
}

function FileText({ file }: { file: CodeResult<CodeFile> | null }): JSX.Element {
  if (file === null) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading the file" />;
  if (file.kind !== "ok") return <p class="empty-note">{refuse(file.kind, "file", file.detail)}</p>;
  const f = file.value;
  const lines = f.text === null ? [] : f.text.replace(/\n$/, "").split("\n");
  return (
    <div class="commit__diff">
      <div class="commit__file"><span class="mono">{f.path}</span><span class="muted">{f.text === null ? sizeText(f.size) : `${lines.length} ${lines.length === 1 ? "line" : "lines"}, ${sizeText(f.size)}`}</span></div>
      {f.text === null
        ? <p class="empty-note code__withheld">{f.withheld === "binary" ? "A binary file: download the code to open it." : "Too large to show here: download the code to read it."}</p>
        : <div class="code__text"><pre class="code__gutter" aria-hidden="true">{lines.map((_, i) => `${i + 1}\n`).join("")}</pre><pre class="code__lines">{f.text}</pre></div>}
    </div>
  );
}

export function CodeBrowser({ at, branches, defaultBranch, onGo }: { at: CodeLocation; branches: readonly string[]; defaultBranch: string; onGo: (next: CodeLocation) => void }): JSX.Element {
  const [tree, setTree] = useState<CodeResult<CodeTree> | null>(null);
  const [file, setFile] = useState<CodeResult<CodeFile> | null>(null);
  useEffect(() => {
    setTree(null);
    let live = true;
    void fetchCodeTree(at.ref, at.dir).then((t) => live && setTree(t));
    return () => { live = false; };
  }, [at.ref, at.dir]);
  // The folder's README opens when no file is chosen, as a repository's front page does.
  const readme = tree?.kind === "ok" ? tree.value.entries.find((e) => e.kind === "file" && README.test(e.name))?.path ?? null : null;
  const shown = at.file ?? readme;
  useEffect(() => {
    setFile(null);
    let live = true;
    if (shown) void fetchCodeFile(at.ref, shown).then((f) => live && setFile(f));
    return () => { live = false; };
  }, [at.ref, shown]);
  const crumbs = at.dir === "" ? [] : at.dir.split("/");
  const refs = branches.includes(at.ref) ? branches : [...branches, at.ref];
  return (
    <section class="code" aria-label="Files">
      <div class="code__bar">
        <label class="code__ref">
          <span class="muted">Branch or commit</span>
          <select value={at.ref} onChange={(e) => onGo({ ref: (e.currentTarget as HTMLSelectElement).value, dir: "", file: null })}>
            {refs.map((r) => <option key={r} value={r}>{/^[0-9a-f]{40,64}$/.test(r) ? `commit ${r.slice(0, 7)}` : r}</option>)}
          </select>
        </label>
        <nav class="code__crumbs" aria-label="Folder">
          <button type="button" class="link-button" onClick={() => onGo({ ...at, dir: "", file: null })}>{tree?.kind === "ok" ? `${tree.value.sha.slice(0, 7)} /` : "/"}</button>
          {crumbs.map((c, i) => <button key={i} type="button" class="link-button" aria-current={i === crumbs.length - 1 ? "location" : undefined} onClick={() => onGo({ ...at, dir: crumbs.slice(0, i + 1).join("/"), file: null })}>{`${c} /`}</button>)}
        </nav>
        <span class="code__downloads">
          <a class="btn btn--quiet btn--small" href={codeDownloadUrl(at.ref, "zip")} download>Download zip</a>
          <a class="btn btn--quiet btn--small" href={codeDownloadUrl(defaultBranch, "bundle")} download title={`${defaultBranch} with its whole history, as a git bundle: git clone reads it`}>{`Download ${defaultBranch} with history`}</a>
        </span>
      </div>
      <div class="code__cols">
        <nav class="git-col code__tree" aria-label="Files in this folder">
          {tree === null ? <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading the folder" /> : tree.kind !== "ok" ? <p class="empty-note">{refuse(tree.kind, "folder", tree.detail)}</p> : (
            <ul class="file-tree">
              {at.dir !== "" && <li><button type="button" class="file-tree__file" onClick={() => onGo({ ...at, dir: crumbs.slice(0, -1).join("/"), file: null })}><span class="mono">..</span></button></li>}
              {tree.value.entries.length === 0 && <li><span class="empty-note">This folder is empty.</span></li>}
              {tree.value.entries.map((e) => (
                <li key={e.path}>
                  {e.kind === "submodule" ? <span class="file-tree__dir mono">{`${e.name} (submodule)`}</span> : (
                    <button type="button" class="file-tree__file" aria-pressed={e.kind === "file" && e.path === shown} onClick={() => onGo(e.kind === "dir" ? { ...at, dir: e.path, file: null } : { ...at, file: e.path })}>
                      <span class="mono">{e.kind === "dir" ? `${e.name}/` : e.name}</span>
                      {e.size !== null && <span class="file-tree__count muted">{sizeText(e.size)}</span>}
                    </button>
                  )}
                </li>
              ))}
              {tree.value.truncated && <li><span class="empty-note">More entries than shown: download the code for all of them.</span></li>}
            </ul>
          )}
        </nav>
        <section class="git-col code__file" aria-label="File">
          {shown ? <FileText file={file} /> : <p class="empty-note">Choose a file to read it.</p>}
        </section>
      </div>
    </section>
  );
}
