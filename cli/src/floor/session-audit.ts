// Session audit (ADR-089, FR-PERSONA-04): every start, renewal, step-up,
// revocation and expiry of a floor session is an operator_action on the
// project's access run, chained and verified like every other record. A
// record names the session by a short digest of its token, never the token.

import { recordOperatorAction } from "./audit.ts";
import type { SessionAuditEvent } from "./auth.ts";
import { projectRun } from "./project-run.ts";

/** Records a session change for the repository at `root`. */
export function recordSessionEvent(root: string, e: SessionAuditEvent): void {
  recordOperatorAction(root, { id: e.userId, roles: e.roles, provider: "local" }, { runId: projectRun(root, "access"), action: e.action, target: e.session, outcome: e.detail });
}
