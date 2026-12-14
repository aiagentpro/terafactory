// ULID generator (design.md §9.2, §9.5: evidence_id and certificate_id are
// ULIDs — lexicographically sortable by creation time, so a directory
// listing is already in write order).

import { randomBytes } from "node:crypto";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TIME_CHARS = 10;
const RANDOM_BYTES = 10;
const MAX_TIME_MS = 2 ** 48 - 1;

export interface UlidSource {
  readonly now?: () => number;
  /** Must return exactly 10 bytes; injected for deterministic tests. */
  readonly random?: () => Uint8Array;
}

/** A 26-character Crockford base32 ULID: 48-bit millisecond time + 80 bits of randomness. */
export function newUlid(source: UlidSource = {}): string {
  const time = (source.now ?? Date.now)();
  if (!Number.isInteger(time) || time < 0 || time > MAX_TIME_MS) {
    throw new RangeError(`ULID time must be an integer in [0, 2^48), got ${time}`);
  }
  const random = (source.random ?? (() => randomBytes(RANDOM_BYTES)))();
  if (random.length !== RANDOM_BYTES) {
    throw new RangeError(`ULID randomness must be ${RANDOM_BYTES} bytes, got ${random.length}`);
  }
  let timePart = "";
  let t = time;
  for (let i = 0; i < TIME_CHARS; i += 1) {
    timePart = CROCKFORD[t % 32]! + timePart;
    t = Math.floor(t / 32);
  }
  let bits = 0n;
  for (const byte of random) bits = (bits << 8n) | BigInt(byte);
  let randomPart = "";
  for (let i = 0; i < 16; i += 1) {
    randomPart = CROCKFORD[Number(bits & 31n)]! + randomPart;
    bits >>= 5n;
  }
  return timePart + randomPart;
}

/** The millisecond time a ULID was minted at (its first 10 characters), or null for a string that is not one. */
export function ulidTime(id: string): number | null {
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) return null;
  let t = 0;
  for (const ch of id.slice(0, TIME_CHARS)) t = t * 32 + CROCKFORD.indexOf(ch);
  return t;
}
