// Search (docs/design.md §13.7 Controls and Keyboard): ⌘K or Ctrl+K from
// any view, results grouped by kind, arrow keys to move, Enter to open,
// Escape to close and return focus. It opens things; it never acts.

import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { fetchSearch, type SearchHit, type SearchResult } from "../api.ts";

/** Keystrokes closer together than this are one query, so typing a key does not send a request per letter. */
const SEARCH_DEBOUNCE_MS = 150;
const KIND_WORD: Readonly<Record<SearchHit["kind"], string>> = { unit: "Units", commit: "Commits", agent: "Agents", record: "Signed records" };

export function isSearchShortcut(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): boolean {
  return e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey;
}

export function shortcutLabel(platform: string): string {
  return /mac|iphone|ipad/i.test(platform) ? "⌘K" : "Ctrl K";
}

export function SearchButton({ onOpen, platform }: { onOpen: () => void; platform: string }): JSX.Element {
  return (
    <button type="button" class="search-button" onClick={onOpen} aria-keyshortcuts="Meta+K Control+K">
      <span>Search</span><kbd>{shortcutLabel(platform)}</kbd>
    </button>
  );
}

function go(href: string): void {
  window.history.pushState(null, "", href);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function SearchResults({ result, active, onPick }: { result: SearchResult | null; active: number; onPick: (h: SearchHit) => void }): JSX.Element {
  const hits = result?.groups.flatMap((g) => g.hits) ?? [];
  let i = -1;
  return (
    <>
      <ul id="search-results" role="listbox" aria-label="Results" class="search__results">
        {result?.groups.map((g) => (
          <li key={g.kind} role="presentation">
            <p class="search__group" id={`search-group-${g.kind}`}>{KIND_WORD[g.kind]}{g.more ? ", showing the first few" : ""}</p>
            <ul role="group" aria-labelledby={`search-group-${g.kind}`}>
              {g.hits.map((h) => {
                i++;
                const index = i;
                return (
                  <li key={`${h.kind}-${h.id}`} id={`search-hit-${index}`} role="option" aria-selected={index === active} class="search__hit" onMouseDown={(e) => {
                    e.preventDefault();
                    onPick(h);
                  }}>
                    <span class="search__label">{h.label}</span>
                    <span class="search__detail">{h.detail}</span>
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
      </ul>
      <p class="search__status" role="status">
        {result === null ? "Type part of a key, title, commit or agent." : result.query !== "" && hits.length === 0 ? `Nothing you can see matches ${result.query}.` : ""}
      </p>
    </>
  );
}

export function SearchDialog({ onClose }: { onClose: () => void }): JSX.Element {
  const [q, setQ] = useState("");
  const [result, setResult] = useState<SearchResult | null>(null);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    if (q.trim() === "") {
      setResult(null);
      return undefined;
    }
    const abort = new AbortController();
    const t = setTimeout(() => {
      void fetchSearch(q, abort.signal).then((r) => {
        setResult(r);
        setActive(0);
      }).catch(() => undefined);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(t);
      abort.abort();
    };
  }, [q]);
  const hits = result?.groups.flatMap((g) => g.hits) ?? [];
  const pick = (h: SearchHit): void => {
    onClose();
    go(h.href);
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "Tab") {
      // A modal keeps focus inside it; the only control is the search field, and Escape leaves.
      e.preventDefault();
      input.current?.focus();
    } else if (e.key === "ArrowDown" && hits.length > 0) {
      e.preventDefault();
      setActive((a) => (a + 1) % hits.length);
    } else if (e.key === "ArrowUp" && hits.length > 0) {
      e.preventDefault();
      setActive((a) => (a - 1 + hits.length) % hits.length);
    } else if (e.key === "Enter" && hits[active]) {
      e.preventDefault();
      pick(hits[active]!);
    }
  };
  return (
    <div class="search-backdrop" onMouseDown={(e) => {
      if (e.target === e.currentTarget) onClose();
    }}>
      <div class="search" role="dialog" aria-modal="true" aria-label="Search the floor" onKeyDown={onKey}>
        <input
          ref={input} class="search__input" type="search" value={q} placeholder="Search units, commits, agents and records"
          role="combobox" aria-expanded={hits.length > 0} aria-controls="search-results" aria-autocomplete="list"
          aria-activedescendant={hits.length > 0 ? `search-hit-${active}` : undefined}
          onInput={(e) => setQ((e.target as HTMLInputElement).value)}
        />
        <SearchResults result={result} active={active} onPick={pick} />
        {result && result.projection.last_event_id !== null && <p class="search__note">Results come from the floor as it was when you typed.</p>}
      </div>
    </div>
  );
}

/** Opens Search on ⌘K or Ctrl+K anywhere, and returns focus to where it was when it closes. */
export function useSearchShortcut(): { readonly open: boolean; readonly show: () => void; readonly hide: () => void } {
  const [open, setOpen] = useState(false);
  const returnTo = useRef<HTMLElement | null>(null);
  const show = (): void => {
    returnTo.current = document.activeElement as HTMLElement | null;
    setOpen(true);
  };
  const hide = (): void => {
    setOpen(false);
    queueMicrotask(() => returnTo.current?.focus());
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (isSearchShortcut(e)) {
        e.preventDefault();
        show();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return { open, show, hide };
}
