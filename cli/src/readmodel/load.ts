// Reads every run's event log in a stable order for the read model
// (design.md §8.2, §8.4). Runs follow the factory index's run.created
// order; runs missing from the index (created before it existed) follow,
// sorted by id. Events keep their order within each run.

import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { readEventLog } from "../loop/event-log.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { listRuns, runEventsPath } from "../audit/event-chain.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";

export function factoryIndexFile(consumerRoot: string): string {
  return join(runtimeDir(consumerRoot), "events.jsonl");
}

/** Run ids in floor order: index order first, then any unindexed runs by id. */
export function orderedRunIds(consumerRoot: string): string[] {
  const index = factoryIndexFile(consumerRoot);
  const indexed = existsSync(index)
    ? readEventLog(index).filter((e) => e.type === "run.created").map((e) => e.run_id)
    : [];
  const onDisk = listRuns(consumerRoot);
  const present = new Set(onDisk);
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const id of [...indexed, ...onDisk]) {
    if (seen.has(id) || !present.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  return ordered;
}

/** Every event of every run under `.terafactory/runtime/runs/`, run by run. */
export function loadFactoryEvents(consumerRoot: string): EventEnvelope[] {
  return orderedRunIds(consumerRoot).flatMap((id) => readEventLog(runEventsPath(consumerRoot, id)));
}

/** One run file as last read: how far, what it held, the unfinished line after it, and the bytes that prove it was only appended to since. */
interface CachedFile {
  size: number;
  ino: number;
  mtimeMs: number;
  events: EventEnvelope[];
  tail: string;
  first: Buffer;
  last: Buffer;
}

// Bytes kept from each end of what was read: an edit that moved or changed them means the file was rewritten, not appended to.
const SAMPLE_BYTES = 512;

function bytesAt(fd: number, from: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  readSync(fd, buf, 0, length, from);
  return buf;
}

/**
 * The floor's event loader (a slice): the same events as
 * loadFactoryEvents, in the same order, but each run's append-only log is
 * read only from where the last call stopped, so a request costs what was
 * appended since the last one rather than the whole history. A file that
 * shrank, was replaced, or whose bytes already read changed, is read again
 * from the start. Audit verification, the certifier and the loop keep
 * reading the files themselves.
 */
export function cachedEventLoader(): (consumerRoot: string) => EventEnvelope[] {
  const files = new Map<string, CachedFile>();
  const fresh = (ino: number): CachedFile => ({ size: 0, ino, mtimeMs: 0, events: [], tail: "", first: Buffer.alloc(0), last: Buffer.alloc(0) });
  const readOn = (fd: number, f: CachedFile, size: number): void => {
    const lines = (f.tail + bytesAt(fd, f.size, size - f.size).toString("utf8")).split("\n");
    // The last piece has no newline yet: a write still in progress, read when it is finished.
    const tail = lines.pop() ?? "";
    const added = lines.filter((l) => l !== "").map((l) => JSON.parse(l) as EventEnvelope);
    f.events.push(...added);
    f.tail = tail;
    f.size = size;
    f.first = bytesAt(fd, 0, Math.min(SAMPLE_BYTES, size));
    f.last = bytesAt(fd, Math.max(0, size - SAMPLE_BYTES), Math.min(SAMPLE_BYTES, size));
  };
  const read = (path: string): EventEnvelope[] => {
    if (!existsSync(path)) {
      files.delete(path);
      return [];
    }
    const st = statSync(path);
    let f = files.get(path);
    if (f && st.ino === f.ino && st.size === f.size && st.mtimeMs === f.mtimeMs) return f.events;
    const fd = openSync(path, "r");
    try {
      const appended = f !== undefined && st.ino === f.ino && st.size > f.size
        && bytesAt(fd, 0, f.first.length).equals(f.first) && bytesAt(fd, f.size - f.last.length, f.last.length).equals(f.last);
      if (appended) {
        try {
          readOn(fd, f!, st.size);
        } catch (err) {
          // Not valid where an append would be: the file was rewritten, so it is read whole below.
          if (!(err instanceof SyntaxError)) throw err;
          f = undefined;
        }
      } else f = undefined;
      if (!f) {
        f = fresh(st.ino);
        files.set(path, f);
        readOn(fd, f, st.size);
      }
      f.mtimeMs = st.mtimeMs;
      return f.events;
    } finally {
      closeSync(fd);
    }
  };
  return (consumerRoot) => orderedRunIds(consumerRoot).flatMap((id) => read(runEventsPath(consumerRoot, id)));
}
