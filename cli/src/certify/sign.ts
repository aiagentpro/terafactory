// Certificate and evidence-root signing (W2-CERT-010, FR-CERT-05,
// NFR-TRUST-02, design.md §9.7). Signatures go through the configured
// signing adapter; the keyring comes only from the trusted policy commit.
// Verification fails closed on anything short of a genuine signature by a
// non-revoked key that was valid when the certificate was issued.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Certificate, Signature } from "../types/generated/certificate.ts";
import { callAdapter } from "../adapters/loader.ts";
import { canonicalJson } from "../runtime/canonical-json.ts";
import { managedFilePath, settingsManaged } from "../config/managed-settings.ts";
import { contractValidator, describeContractErrors } from "../schema/contracts.ts";

// Local `git show` on an existing clone; 30s covers a cold, large repository.
const GIT_TIMEOUT_MS = 30_000;
// One ssh-keygen invocation; an encrypted key waiting for a passphrase must not hang the line.
const SIGNING_TIMEOUT_MS = 30_000;

/**
 * Merkle root over evidence content hashes: leaves are the sorted hashes,
 * leaf = sha256("leaf:" + hash), node = sha256("node:" + left + right),
 * an odd node is promoted. No evidence is sha256("empty").
 */
export function merkleRoot(contentHashes: readonly string[]): string {
  const h = (s: string) => createHash("sha256").update(s).digest("hex");
  let level = [...contentHashes].sort().map((c) => h(`leaf:${c}`));
  if (level.length === 0) return `sha256:${h("empty")}`;
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? h(`node:${level[i]}${level[i + 1]}`) : level[i]!);
    level = next;
  }
  return `sha256:${level[0]}`;
}

/** The evidence root a certificate should carry, recomputed from its own check results. */
export function evidenceRootOf(certificate: Pick<Certificate, "checks">): string {
  const digests = [...certificate.checks.required, ...certificate.checks.optional].map((c) => c.evidence_digest).filter((d) => d !== "");
  return merkleRoot(digests);
}

/** Bytes a certificate signature covers: the canonical certificate without its top-level signature. */
export function certificateSigningPayload(certificate: Certificate): string {
  const unsigned: Certificate = { ...certificate };
  delete unsigned.signature;
  return canonicalJson(unsigned);
}

export class SigningError extends Error {
  constructor(message: string, readonly failure_mode: "certify.keyring_unavailable" | "certify.signing_failed") {
    super(message);
    this.name = "SigningError";
  }
}

export interface SigningContext {
  readonly repoRoot: string;
  /** `signing.provider` from the trusted policy. */
  readonly provider: string;
  /** Keyring JSON extracted from the trusted ref (readTrustedKeyring); absent means none could be read. */
  readonly keyringPath?: string;
  readonly adapterRoot?: string;
}

export interface TrustedKeyring {
  readonly path: string;
  readonly cleanup: () => void;
}

/**
 * Extracts `<commit>:<keyringPath>` to a temp file after validating it
 * against signing-keyring.schema.yaml; undefined when absent at that
 * commit. Throws SigningError (`certify.keyring_unavailable`) if present
 * but invalid.
 */
export function readTrustedKeyring(repoRoot: string, commit: string, keyringPath: string): TrustedKeyring | undefined {
  // On the platform the trusted keyring is the one it keeps with the settings, which no ticket's agent can reach (ADR-090 D4).
  if (settingsManaged(repoRoot)) {
    const kept = managedFilePath(repoRoot, "keyring.json");
    return existsSync(kept) ? keyringFrom(readFileSync(kept, "utf8"), "the platform's keyring") : undefined;
  }
  const shown = spawnSync("git", ["show", `${commit}:${keyringPath}`], { cwd: repoRoot, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (shown.status !== 0 || shown.error) return undefined;
  return keyringFrom(shown.stdout, `keyring ${keyringPath} at ${commit}`);
}

/** `text` validated as a keyring and put in a temp file for the signer; throws SigningError (`certify.keyring_unavailable`) naming `what`. */
export function keyringFrom(text: string, what: string): TrustedKeyring {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new SigningError(`${what} is not JSON: ${(cause as Error).message}`, "certify.keyring_unavailable");
  }
  const check = contractValidator().check("signing-keyring.schema.yaml", parsed);
  if (!check.ok) throw new SigningError(`${what} is invalid: ${describeContractErrors(check.errors)}`, "certify.keyring_unavailable");
  const dir = mkdtempSync(join(tmpdir(), "tera-keyring-"));
  const path = join(dir, "keyring.json");
  writeFileSync(path, text);
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function withPayload<T>(payload: string, fn: (path: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "tera-sign-"));
  try {
    const path = join(dir, "payload");
    writeFileSync(path, payload);
    return await fn(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function signingCall(ctx: SigningContext, fn: string, args: readonly string[]) {
  return callAdapter({
    category: "signing",
    impl: ctx.provider,
    fn,
    args,
    repoRoot: ctx.repoRoot,
    timeoutMs: SIGNING_TIMEOUT_MS,
    ...(ctx.adapterRoot ? { terafactoryRoot: ctx.adapterRoot } : {}),
    env: { ...process.env, ...(ctx.keyringPath ? { TERA_SIGNING_KEYRING: ctx.keyringPath } : {}) },
  });
}

async function signPayload(ctx: SigningContext, payload: string): Promise<Signature> {
  const result = await withPayload(payload, (path) => signingCall(ctx, "tera_signing_sign", [path]));
  const body = result.parsed as { ok?: boolean; reason?: string; signature?: string; key_id?: string; key_provider?: string; rotation?: Signature["rotation"] } | undefined;
  if (body?.ok !== true || !body.signature || !body.key_id) {
    throw new SigningError(`signing/${ctx.provider} refused to sign: ${body?.reason ?? "no response"}`, "certify.signing_failed");
  }
  return { key_id: body.key_id, sig: body.signature, ...(body.key_provider ? { key_provider: body.key_provider } : {}), ...(body.rotation ? { rotation: body.rotation } : {}) };
}

/**
 * Signs the evidence root, then the certificate (whose signed bytes include
 * the root's signature). With provider `none` the certificate is returned
 * unsigned. Throws SigningError when a configured signer cannot sign — a
 * certificate that should be signed is never silently emitted unsigned.
 */
export async function signCertificate(certificate: Certificate, ctx: SigningContext): Promise<Certificate> {
  if (ctx.provider === "none") return certificate;
  if (!ctx.keyringPath) throw new SigningError(`signing/${ctx.provider} is configured but no keyring was found at the trusted ref`, "certify.keyring_unavailable");
  const root = certificate.evidence_root?.digest ?? evidenceRootOf(certificate);
  const rootSignature = await signPayload(ctx, root);
  const withRoot: Certificate = { ...certificate, evidence_root: { digest: root, signature: rootSignature } };
  return { ...withRoot, signature: await signPayload(ctx, certificateSigningPayload(withRoot)) };
}

export type VerifyFailure =
  | "unsigned"
  | "evidence_root_mismatch"
  | "unknown_key"
  | "revoked_key"
  | "key_not_valid_at_signing"
  | "signature_invalid"
  | "verifier_unavailable";

export type VerifyResult =
  | { readonly valid: true; readonly key_id: string }
  | { readonly valid: false; readonly part: "certificate" | "evidence_root"; readonly reason: VerifyFailure };

async function verifyPayload(ctx: SigningContext, payload: string, sig: Signature, signedAt: string): Promise<VerifyFailure | undefined> {
  if (!ctx.keyringPath) return "verifier_unavailable";
  const result = await withPayload(payload, (path) => signingCall(ctx, "tera_signing_verify", [path, sig.sig, sig.key_id, signedAt]));
  const body = result.parsed as { ok?: boolean; verified?: boolean; reason?: string } | undefined;
  if (body?.ok !== true) return "verifier_unavailable";
  if (body.verified === true) return undefined;
  const known: readonly VerifyFailure[] = ["unknown_key", "revoked_key", "key_not_valid_at_signing", "signature_invalid"];
  return known.includes(body.reason as VerifyFailure) ? (body.reason as VerifyFailure) : "signature_invalid";
}

/**
 * Verifies both signatures against the trusted keyring at the
 * certificate's `certified_at`, and that the evidence root matches the
 * certificate's own check results. Any gap is `valid: false`.
 */
export async function verifyCertificate(certificate: Certificate, ctx: SigningContext): Promise<VerifyResult> {
  const signedAt = certificate.timestamps.certified_at;
  if (!certificate.signature) return { valid: false, part: "certificate", reason: "unsigned" };
  const root = certificate.evidence_root;
  if (!root?.signature) return { valid: false, part: "evidence_root", reason: "unsigned" };
  if (root.digest !== evidenceRootOf(certificate)) return { valid: false, part: "evidence_root", reason: "evidence_root_mismatch" };
  const rootFailure = await verifyPayload(ctx, root.digest, root.signature, signedAt);
  if (rootFailure) return { valid: false, part: "evidence_root", reason: rootFailure };
  const certFailure = await verifyPayload(ctx, certificateSigningPayload(certificate), certificate.signature, signedAt);
  if (certFailure) return { valid: false, part: "certificate", reason: certFailure };
  return { valid: true, key_id: certificate.signature.key_id };
}
