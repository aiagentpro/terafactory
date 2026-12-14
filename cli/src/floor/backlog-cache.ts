// The tracker's backlog, kept for the floor. A person
// opening the floor is answered from the last value at once, however old, with
// its age; the tracker is asked again in the background, by one call however
// many are waiting, and the page takes the new answer in place. Only a floor
// with no value at all, or whose value an action made wrong, waits for the
// tracker. The last good value is kept on disk, so a restart does not empty
// it. A tracker that fails leaves the last good backlog in place, marked old;
// any answer it gives, an empty board's not_set_up too, replaces it.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import type { Backlog } from "../services/backlog.ts";

/** A value this young is served as it is. */
export const BACKLOG_FRESH_MS = 5_000;
/** An entry someone asked for within this long is kept warm in the background. */
const WARM_WINDOW_MS = 2 * 60_000;

interface Entry {
  value: Backlog | undefined;
  at: number;
  askedAt: number;
  /** An action changed what the tracker lists: the value is not served before the next answer. */
  dirty: boolean;
  /** Why the last refresh failed, while a good value stands in for it. */
  error: string | undefined;
  inflight: Promise<void> | undefined;
  fetch: () => Promise<Backlog>;
}

export interface KeptBacklog {
  readonly backlog: Backlog;
  /** How long ago the tracker answered, in ms. */
  readonly age_ms: number;
  /** Set when the tracker's last answer was a failure and this is the last good one. */
  readonly error?: string;
}

/** Where the last good answer is kept between processes; a store that fails only costs a wait on the tracker. */
export interface BacklogStore {
  readonly load: (key: string) => { readonly backlog: Backlog; readonly at: number } | undefined;
  readonly save: (key: string, backlog: Backlog, at: number) => void;
}

export interface BacklogCache {
  /** The backlog for `key`: kept, or fetched when there is none or an action made it wrong. */
  readonly get: (key: string, fetch: () => Promise<Backlog>) => Promise<KeptBacklog>;
  /** Starts an answer for `key` without waiting for it, so the next person finds one. */
  readonly warm: (key: string, fetch: () => Promise<Backlog>) => void;
  /** An action may have changed the tracker: nothing kept is served before the tracker answers again. */
  readonly dirty: () => void;
  /** Stops the background timer. */
  readonly close: () => void;
}

export function backlogCache(now: () => number, warmEveryMs: number = BACKLOG_FRESH_MS, store?: BacklogStore): BacklogCache {
  const entries = new Map<string, Entry>();

  const refresh = (key: string, e: Entry): Promise<void> => {
    e.inflight ??= e.fetch().then((b) => {
      // Only a failure keeps the last good backlog: a board emptied on the platform answers not_set_up, which is true.
      if (b.kind !== "error" || e.value?.kind !== "ok") {
        e.value = b;
        e.at = now();
        e.error = undefined;
        if (b.kind !== "error") store?.save(key, b, e.at);
      } else {
        e.error = b.detail;
      }
      e.dirty = false;
    }).catch((err: unknown) => {
      if (e.value?.kind !== "ok") throw err;
      e.error = err instanceof Error ? err.message : String(err);
      e.dirty = false;
    }).finally(() => {
      e.inflight = undefined;
    });
    return e.inflight;
  };

  const entryFor = (key: string, fetch: () => Promise<Backlog>): Entry => {
    let e = entries.get(key);
    if (!e) {
      const saved = store?.load(key);
      entries.set(key, (e = { value: saved?.backlog, at: saved?.at ?? 0, askedAt: now(), dirty: false, error: undefined, inflight: undefined, fetch }));
    }
    e.fetch = fetch;
    return e;
  };

  const kept = (e: Entry): KeptBacklog => ({ backlog: e.value as Backlog, age_ms: Math.max(0, now() - e.at), ...(e.error !== undefined ? { error: e.error } : {}) });

  const timer = setInterval(() => {
    for (const [key, e] of entries) {
      if (now() - e.askedAt < WARM_WINDOW_MS && !e.inflight && now() - e.at >= BACKLOG_FRESH_MS) void refresh(key, e).catch(() => undefined);
    }
  }, warmEveryMs);
  timer.unref();

  return {
    get: async (key, fetch) => {
      const e = entryFor(key, fetch);
      e.askedAt = now();
      // Any kept answer is given at once, its age with it; an old one is asked for again behind it.
      if (e.value !== undefined && !e.dirty) {
        if (now() - e.at >= BACKLOG_FRESH_MS) void refresh(key, e).catch(() => undefined);
        return kept(e);
      }
      await refresh(key, e);
      return kept(e);
    },
    warm: (key, fetch) => {
      const e = entryFor(key, fetch);
      void refresh(key, e).catch(() => undefined);
    },
    dirty: () => {
      for (const e of entries.values()) e.dirty = true;
    },
    close: () => clearInterval(timer),
  };
}

const STORE_VERSION = 1;

/**
 * The last good answers in one JSON file at `path` (gitignored runtime state):
 * read back when a process starts with none, so a restart answers at once. A
 * file that is missing, unreadable or of another version is no answer.
 */
export function fileBacklogStore(path: string, log: (line: string) => void = (l) => process.stderr.write(`${l}\n`)): BacklogStore {
  const read = (): Record<string, { backlog: Backlog; at: number }> => {
    if (!existsSync(path)) return {};
    try {
      const doc = JSON.parse(readFileSync(path, "utf8")) as { schema_version?: number; entries?: Record<string, { backlog: Backlog; at: number }> };
      return doc.schema_version === STORE_VERSION && doc.entries ? doc.entries : {};
    } catch (e) {
      log(JSON.stringify({ event: "backlog.store_unreadable", path, detail: (e as Error).message }));
      return {};
    }
  };
  return {
    load: (key) => {
      const hit = read()[key];
      return hit?.backlog.kind === "ok" && typeof hit.at === "number" ? hit : undefined;
    },
    save: (key, backlog, at) => {
      try {
        mkdirSync(dirname(path), { recursive: true });
        atomicWriteFileSync(path, JSON.stringify({ schema_version: STORE_VERSION, entries: { ...read(), [key]: { backlog, at } } }));
      } catch (e) {
        log(JSON.stringify({ event: "backlog.store_failed", path, detail: (e as Error).message }));
      }
    },
  };
}

