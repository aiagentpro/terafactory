// Runtime directory layout and trace ids. Run and unit state under
// .terafactory/runtime/runs/<run_id>/ is owned by the loop (design §7.5);
// this module holds only what every command shares.

import { randomBytes } from "node:crypto";
import { join } from "node:path";

export function runtimeDir(consumerRoot: string): string {
  return join(consumerRoot, ".terafactory", "runtime");
}

export function haltLogDir(consumerRoot: string): string {
  return join(runtimeDir(consumerRoot), "halt-log");
}

/** Time-prefixed, sortable id with 80 bits of entropy (UUIDv7 shape). */
export function newTraceId(): string {
  const time = Date.now().toString(16).padStart(12, "0");
  const entropy = randomBytes(10).toString("hex");
  return `${time.slice(0, 8)}-${time.slice(8, 12)}-7${entropy.slice(0, 3)}-${entropy.slice(3, 7)}-${entropy.slice(7)}`;
}
