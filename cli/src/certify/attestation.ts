// Control attestations (ADR-040, design.md §12.7): a named
// person's sign-off for a pack control's rule, bound to one revision and
// recorded only after the floor has checked server-side that the person
// holds the role the control names. Stored beside the certificates, in the
// repository; the certifier reads only those whose content hash holds and
// whose subject is the one it certifies.

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { canonicalDigest, canonicalJson } from "../runtime/canonical-json.ts";
import { newUlid } from "../runtime/ulid.ts";
import type { ControlAttestation } from "../types/generated/control-attestation.ts";
import type { LoadedPack } from "../packs/load.ts";

export class AttestationError extends Error {
  constructor(message: string, readonly failure_mode: "attestation.unknown_rule" | "attestation.role_missing") {
    super(message);
    this.name = "AttestationError";
  }
}

/** `.terafactory/attestations/<commit>/`: one file per attestation, committed with the evidence when policy says so. */
export function attestationDir(repoRoot: string, commit: string): string {
  return join(repoRoot, ".terafactory", "attestations", commit);
}

/** The role a pack control's rule needs, or undefined when no control of the policy's packs names the rule. */
export function ruleRole(packs: readonly LoadedPack[], ruleId: string): string | undefined {
  return packs.flatMap((p) => p.controls).flatMap((c) => c.proven_by.attestations ?? []).find((a) => a.rule_id === ruleId)?.role;
}

/**
 * Records `by`'s attestation of `ruleId` for `subject`. Refused typed when no
 * control names the rule or `by` lacks the role it names; returns the record.
 */
export function recordAttestation(repoRoot: string, packs: readonly LoadedPack[], input: { readonly ruleId: string; readonly by: string; readonly roles: readonly string[]; readonly subject: ControlAttestation["subject"]; readonly note?: string; readonly at: Date }): ControlAttestation {
  const role = ruleRole(packs, input.ruleId);
  if (role === undefined) throw new AttestationError(`no control of this policy's packs names the rule ${input.ruleId}`, "attestation.unknown_rule");
  if (!input.roles.includes(role)) throw new AttestationError(`${input.ruleId} needs the ${role} role, which ${input.by} does not hold`, "attestation.role_missing");
  const body: Omit<ControlAttestation, "content_hash"> = {
    schema_version: 1, attestation_id: newUlid({ now: () => input.at.getTime() }), rule_id: input.ruleId, role, by: input.by,
    subject: { commit: input.subject.commit, tree: input.subject.tree }, ...(input.note ? { note: input.note } : {}), at: input.at.toISOString(),
  };
  const record: ControlAttestation = { ...body, content_hash: canonicalDigest(body) };
  const dir = attestationDir(repoRoot, input.subject.commit);
  mkdirSync(dir, { recursive: true });
  atomicWriteFileSync(join(dir, `${record.attestation_id}.json`), `${canonicalJson(record)}\n`, { durable: true });
  return record;
}

/** The attestations bound to `subject` whose content hash holds; a file that is not one, or was edited, is never read as one. */
/** Every sound attestation kept in the project, of any revision, for a view that projects sign-offs over time. */
export function allAttestations(repoRoot: string): ControlAttestation[] {
  const base = join(repoRoot, ".terafactory", "attestations");
  if (!existsSync(base)) return [];
  return readdirSync(base).flatMap((commit) => readdirSync(join(base, commit)).filter((f) => f.endsWith(".json")).flatMap((f) => {
    try {
      const a = JSON.parse(readFileSync(join(base, commit, f), "utf8")) as ControlAttestation;
      const { content_hash, ...body } = a;
      return content_hash === canonicalDigest(body) && a.subject?.commit === commit ? [a] : [];
    } catch {
      // Unreadable: not an attestation.
      return [];
    }
  }));
}

export function attestationsFor(repoRoot: string, subject: ControlAttestation["subject"]): ControlAttestation[] {
  const dir = attestationDir(repoRoot, subject.commit);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).sort().flatMap((f) => {
    try {
      const a = JSON.parse(readFileSync(join(dir, f), "utf8")) as ControlAttestation;
      const { content_hash, ...body } = a;
      return content_hash === canonicalDigest(body) && a.subject?.commit === subject.commit && a.subject.tree === subject.tree ? [a] : [];
    } catch {
      // Unreadable: not an attestation.
      return [];
    }
  });
}
