// Which part of terafactory produces each gate's evidence. The PR
// wait, the merge queue's rerun and the CI ingest each asked this on their
// own and drifted: the PR wait once waited on the git host for a pack's
// oracle it never runs. They all ask here now.

import type { TrustedPolicy } from "../certify/policy-ref.ts";
import { adapterGateIds } from "../evidence/adapter-gate.ts";
import { commandGateIds } from "../evidence/command-gate.ts";
import { extensions } from "../extension/registry.ts";
import { PACK_GATE_PREFIX } from "../packs/oracle-gate.ts";
import { isHoldoutGate } from "./proof-methods.ts";
import { TEST_INTEGRITY_GATE } from "./test-integrity.ts";

/** A project command, a scanner or suite adapter, an extension's gates (a graph it indexed), a pack's oracle, the test-integrity check, the inspector's proofs, or a check run on the git host. */
export type GateProducer = "command" | "adapter" | "extension" | "pack" | "integrity" | "holdout" | "host";

/** Who produces `gateId`'s evidence under `policy`: every gate terafactory does not run itself is the git host's. */
export function gateProducer(policy: TrustedPolicy, gateId: string): GateProducer {
  if (commandGateIds(policy).includes(gateId)) return "command";
  if (adapterGateIds(policy).includes(gateId)) return "adapter";
  if (extensions.gateOwner(policy, gateId)) return "extension";
  if (gateId.startsWith(PACK_GATE_PREFIX)) return "pack";
  if (gateId === TEST_INTEGRITY_GATE) return "integrity";
  if (isHoldoutGate(gateId)) return "holdout";
  return "host";
}
