// Secret redaction for harness-client transcripts and final messages
// before persistence (W3-RUNNER-005, NFR-SECURITY-01, CONTRACT.md rule 4:
// "Redacts secrets from transcripts and final messages before
// persistence"). Two independent layers, both applied:
//
//  1. Exact-value redaction: any environment variable currently set
//     whose NAME looks like it holds a secret (SECRET_ENV_NAME_PATTERN)
//     has its VALUE replaced wherever it appears verbatim. This is the
//     precise, high-confidence layer — it catches exactly the secrets
//     this process actually holds, regardless of shape.
//  2. Pattern redaction: named regexes for common secret shapes (GitHub
//     tokens, AWS access keys, OpenAI/Anthropic-style keys, Slack
//     tokens, PEM private key blocks, Bearer headers) catch secrets
//     that leak into agent output without living in this process's own
//     environment.
//
// Deliberately NOT a blanket high-entropy-string heuristic: coding-agent
// transcripts are full of legitimate long hex/base64 strings (git SHAs,
// file hashes, base64 diffs) that a blanket heuristic would mangle,
// destroying transcript usefulness for no security gain.

/** What a redacted value reads as; the floor names it in words for people. */
export const REDACTED = "[REDACTED]";

// Below this length, a value is common, legitimate config ("true",
// "8080", "dev") rather than a secret — redacting it would only produce
// noisy, useless transcripts.
const MIN_SECRET_VALUE_LENGTH = 8;

// Matched case-insensitively against the env var NAME, never the value.
const SECRET_ENV_NAME_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|_PAT\b|PRIVATE)/i;

const SECRET_SHAPES: readonly (readonly [kind: string, pattern: RegExp])[] = [
  ["github_token", /gh[pousr]_[A-Za-z0-9]{36,}/g],
  ["api_secret_key", /sk-[A-Za-z0-9-]{20,}/g], // OpenAI/Anthropic-style
  ["aws_access_key_id", /AKIA[0-9A-Z]{16}/g],
  ["slack_token", /xox[baprs]-[A-Za-z0-9-]{10,}/g],
  ["private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
  // A token has a digit or mixed case; all-lowercase words ("Bearer not-a-real-token") are a test's placeholder (AW-100).
  ["bearer_token", /Bearer (?=[A-Za-z0-9._-]*(?:\d|[A-Z][A-Za-z0-9._-]*[a-z]|[a-z][A-Za-z0-9._-]*[A-Z]))[A-Za-z0-9._-]{20,}/g],
];

// Values from the configured secret store (the consumer's .env files), secret whatever their name (W12-AUDIT-002).
const registeredSecretValues = new Set<string>();

/**
 * A site's bare address (https://example.atlassian.net/): scheme and host only. It names where a service is,
 * never grants access, and every link to that service starts with it; a path, query or credentials may carry a
 * secret (a webhook URL does), so an address with any of them stays secret.
 */
export function isSiteAddress(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return false;
  }
  return (url.protocol === "https:" || url.protocol === "http:") && url.username === "" && url.password === "" && url.pathname === "/" && url.search === "" && url.hash === "" && /^https?:\/\/[^/?#]+\/?$/.test(value.trim());
}

// An account's email address beside its token (JIRA_EMAIL): it names a person, who is shown by it on the floor.
const EMAIL_ADDRESS = /^[^\s@:/]+@[^\s@:/]+\.[A-Za-z]{2,}$/;

/**
 * Marks values as secrets for every later redaction in this process, e.g. everything loaded from `.env`; a site's
 * bare address is not one, and neither is an email address, which identifies the person who requested or approved
 * a ticket rather than granting access (ADR-097).
 */
export function registerSecretValues(values: Iterable<string>): void {
  for (const value of values) if (value.length >= MIN_SECRET_VALUE_LENGTH && !isSiteAddress(value) && !EMAIL_ADDRESS.test(value.trim())) registeredSecretValues.add(value);
}

/** Values of currently-set env vars whose NAME suggests they hold a secret, plus every registered secret value, longest first. */
export function collectKnownSecretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  const values: string[] = [...registeredSecretValues];
  for (const [name, value] of Object.entries(env)) {
    if (!value || value.length < MIN_SECRET_VALUE_LENGTH) continue;
    if (SECRET_ENV_NAME_PATTERN.test(name)) values.push(value);
  }
  // Longest first: if one configured secret's value happens to be a
  // substring of another, redacting the longer one first avoids leaving
  // a partial (still-identifying) remainder of the shorter match.
  return values.sort((a, b) => b.length - a.length);
}

/** Redacts known secret values and common secret shapes from `text`. Never throws — a redaction failure must not block a caller's own error handling. */
export function redactText(text: string, knownSecretValues: readonly string[] = collectKnownSecretValues()): string {
  let result = text;
  for (const value of knownSecretValues) {
    if (!value) continue;
    result = result.split(value).join(REDACTED);
  }
  for (const [, pattern] of SECRET_SHAPES) {
    result = result.replace(pattern, REDACTED);
  }
  return result;
}

/** Every string inside `value` redacted, structure preserved — for documents about to be persisted or sent. */
export function redactDeep<T>(value: T, knownSecretValues: readonly string[] = collectKnownSecretValues()): T {
  if (typeof value === "string") return redactText(value, knownSecretValues) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, knownSecretValues)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, knownSecretValues)])) as T;
  }
  return value;
}

/**
 * Routes everything the process writes to stdout and stderr through
 * redaction — the display surface of every CLI command, adapter JSON
 * included. Byte chunks pass through untouched.
 */
export function installOutputRedaction(streams: readonly NodeJS.WriteStream[] = [process.stdout, process.stderr]): void {
  for (const stream of streams) {
    const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
    stream.write = ((chunk: unknown, ...rest: unknown[]) =>
      write(typeof chunk === "string" ? redactText(chunk) : chunk, ...rest)) as typeof stream.write;
  }
}

/** The kinds of secret present in `text` — `known_value` or a shape name — never the secrets themselves. */
export function detectSecretKinds(text: string, knownSecretValues: readonly string[] = collectKnownSecretValues()): string[] {
  const kinds = new Set<string>();
  if (knownSecretValues.some((v) => v !== "" && text.includes(v))) kinds.add("known_value");
  for (const [kind, pattern] of SECRET_SHAPES) if (new RegExp(pattern.source).test(text)) kinds.add(kind);
  return [...kinds].sort();
}
