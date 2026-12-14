// RFC 8785 (JCS) canonical JSON. Every digest over a structured document
// (evidence content_hash, certificate, audit chain) goes through this one
// function, so two independent producers hash byte-identical input
// (design.md §9.2, §9.5).

import { createHash } from "node:crypto";

export class CanonicalJsonError extends Error {
  readonly failure_mode = "canonical_json_unrepresentable";
  constructor(message: string) {
    super(message);
    this.name = "CanonicalJsonError";
  }
}

/**
 * Serializes `value` as RFC 8785 canonical JSON: object keys sorted by
 * UTF-16 code unit, no insignificant whitespace, ECMAScript number and
 * string serialization. Object properties whose value is `undefined` are
 * omitted (they have no JSON representation). Throws CanonicalJsonError
 * for values JSON cannot represent (non-finite numbers, bigint, functions,
 * symbols, `undefined` array elements).
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, "$");
}

/** `sha256:<hex>` over the canonical JSON of `value`. */
export function canonicalDigest(value: unknown): string {
  return sha256Digest(canonicalJson(value));
}

/** `sha256:<hex>` over raw bytes or UTF-8 text. */
export function sha256Digest(content: string | Uint8Array): string {
  return "sha256:" + createHash("sha256").update(content).digest("hex");
}

function serialize(value: unknown, path: string): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new CanonicalJsonError(`${path}: non-finite number has no JSON form`);
      return JSON.stringify(value);
    case "object":
      break;
    default:
      throw new CanonicalJsonError(`${path}: ${typeof value} has no JSON form`);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item, i) => {
      if (item === undefined) throw new CanonicalJsonError(`${path}[${i}]: undefined has no JSON form`);
      return serialize(item, `${path}[${i}]`);
    }).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    // Default sort compares UTF-16 code units, which is exactly JCS's key order.
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${serialize(v, `${path}.${k}`)}`).join(",")}}`;
}
