// A signed-certificate fixture shared by tests/certify and the floor's
// tamper check: an origin whose trusted policy signs with ssh and
// commits the keyring, and a clone with fresh PASS evidence on its HEAD.

import { policyDigestOf } from "../../cli/src/certify/policy-ref.ts";
import { EvidenceStore } from "../../cli/src/evidence/store.ts";
import { draft } from "../evidence/helpers.ts";
import { commitFile, git, originClone, policyYaml, type OriginClone } from "./git-fixture.ts";
import type { TestKey } from "./keys.ts";

/** An origin whose trusted policy signs with `ssh` and commits `keyring`; the clone has fresh PASS evidence on HEAD. */
export function signedFixture(opts: { keys: TestKey[]; keyring: string; refuseUnsigned?: boolean; provider?: "ssh" | "none"; commitKeyring?: boolean }): OriginClone {
  const provider = opts.provider ?? "ssh";
  const policy = policyYaml(["test.unit"], `${opts.refuseUnsigned ? "  refuse_unsigned: true\n" : ""}signing:\n  provider: ${provider}\n  keyring: keys/keyring.json\n`);
  const f = originClone(policy);
  if (opts.commitKeyring !== false) {
    // Put the keyring on origin/main, where the trusted policy lives.
    git(f.clone, "checkout", "-q", "main");
    commitFile(f.clone, "keys/keyring.json", opts.keyring, "trusted keyring");
    git(f.clone, "push", "-q", "origin", "main");
    git(f.clone, "fetch", "-q", "origin");
    git(f.clone, "checkout", "-q", "-B", "feat/change", "main");
  }
  const head = commitFile(f.clone, "src/a.ts", "a\n", "change");
  const tree = git(f.clone, "rev-parse", "HEAD^{tree}");
  const base = git(f.clone, "rev-parse", "origin/main");
  new EvidenceStore({ repoRoot: f.clone }).write(draft({
    gate_id: "test.unit",
    subject: { commit: head, tree, base },
    producer: { ...draft().producer, policy_digest: policyDigestOf(policy) },
    finished_at: new Date().toISOString(),
  }));
  return f;
}

