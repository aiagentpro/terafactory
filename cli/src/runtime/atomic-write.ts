// Shared write-to-temp-then-rename primitive (ADR-010, design.md §19.5).
// Without it, a SIGKILL mid-write leaves a truncated file and resume
// becomes impossible — every runtime YAML/JSON write in the codebase
// goes through this one function so that guarantee holds everywhere,
// not just where someone remembered to write it out by hand.

import { closeSync, fsyncSync, openSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";

export interface AtomicWriteOptions {
  /** fsync the file and its directory so the write also survives power loss, not just a process kill (evidence, design.md §9.2). */
  readonly durable?: boolean;
}

export function atomicWriteFileSync(path: string, content: string | Uint8Array, options: AtomicWriteOptions = {}): void {
  const tmp = `${path}.tmp.${randomBytes(4).toString("hex")}`;
  if (!options.durable) {
    writeFileSync(tmp, content, typeof content === "string" ? "utf8" : undefined);
    renameSync(tmp, path);
    return;
  }
  const fd = openSync(tmp, "w");
  try {
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  const dirFd = openSync(dirname(path), "r");
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}
