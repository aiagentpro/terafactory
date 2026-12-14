// The signed records on disk, for the floor (design.md §13.7 Git and
// Signed record). Certificates live in the consumer's repository under
// .terafactory/certificates/<commit>/<certificate_id>.json (certify/
// certificate.ts); this reads them, validates each against its contract
// and never repairs one: an unreadable or invalid file is reported as such.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { contractValidator } from "../schema/contracts.ts";
import type { Certificate } from "../types/generated/certificate.ts";

export interface StoredCertificate {
  readonly certificate: Certificate;
  /** Repository-relative path of the certificate file. */
  readonly path: string;
  /** Repository-relative path of its in-toto statement, when present. */
  readonly statementPath: string | null;
}

export interface UnreadableCertificate {
  readonly path: string;
  readonly reason: "unparseable" | "invalid";
}

export function certificatesDir(consumerRoot: string): string {
  return join(consumerRoot, ".terafactory", "certificates");
}

/** Every certificate file under the store, valid or not, in path order. */
export function readCertificates(consumerRoot: string): { readonly valid: readonly StoredCertificate[]; readonly unreadable: readonly UnreadableCertificate[] } {
  const root = certificatesDir(consumerRoot);
  const valid: StoredCertificate[] = [];
  const unreadable: UnreadableCertificate[] = [];
  if (!existsSync(root)) return { valid, unreadable };
  const validator = contractValidator();
  for (const commit of readdirSync(root).sort()) {
    const dir = join(root, commit);
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".json") && !f.endsWith(".intoto.json")).sort();
    } catch {
      // A stray file where a commit directory belongs is not a certificate.
      continue;
    }
    for (const f of files) {
      const path = relative(consumerRoot, join(dir, f));
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(join(dir, f), "utf8"));
      } catch {
        unreadable.push({ path, reason: "unparseable" });
        continue;
      }
      if (!validator.check("certificate.schema.yaml", parsed).ok) {
        unreadable.push({ path, reason: "invalid" });
        continue;
      }
      const statement = join(dir, f.replace(/\.json$/, ".intoto.json"));
      valid.push({ certificate: parsed as Certificate, path, statementPath: existsSync(statement) ? relative(consumerRoot, statement) : null });
    }
  }
  return { valid, unreadable };
}
