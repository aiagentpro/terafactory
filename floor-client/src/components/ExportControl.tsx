// Export for audit (docs/design.md §13.5, §13.7 Controls): pick who the
// report is for, and the browser saves a self-contained file carrying only
// what that audience may read. Non-mutating: it changes no lifecycle state.

import { ROLE_LABEL } from "../roles.ts";
import type { JSX } from "preact";
import { useState } from "preact/hooks";
import { postExport, type Me } from "../api.ts";
import type { Persona } from "../../../cli/src/types/generated/vocabulary.ts";

const PERSONA_WORD = ROLE_LABEL;

function save(fileName: string, html: string): void {
  const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function ExportControl({ me, runId, unitId }: { me: Pick<Me, "roles" | "actions">; runId: string; unitId?: string }): JSX.Element | null {
  const [audience, setAudience] = useState<Persona>(me.roles.includes("auditor") ? "auditor" : me.roles[0] ?? "auditor");
  const [status, setStatus] = useState<{ readonly text: string; readonly ok: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  if (!me.actions?.export) return null;
  const run = async (): Promise<void> => {
    setBusy(true);
    const r = await postExport({ run_id: runId, ...(unitId ? { unit_id: unitId } : {}), audience });
    setBusy(false);
    if (r.ok) save(r.fileName, r.html);
    setStatus(r.ok ? { ok: true, text: `Exported ${r.fileName} for the ${PERSONA_WORD[audience].toLowerCase()} audience${r.withheld ? ", with some fields left out for that audience" : ""}.` } : { ok: false, text: r.detail });
  };
  return (
    <div class="export-control" role="group" aria-label="Export for audit">
      <label class="view-control"><span>For</span>
        <select value={audience} onChange={(e) => setAudience((e.target as HTMLSelectElement).value as Persona)}>
          {(Object.keys(PERSONA_WORD) as Persona[]).map((p) => <option key={p} value={p}>{PERSONA_WORD[p]}</option>)}
        </select>
      </label>
      <button type="button" class="action__button" disabled={busy} aria-busy={busy} onClick={() => void run()}>Export for audit</button>
      <span class={`action__result${status && !status.ok ? " action__result--refused" : ""}`} role="status">{status?.text ?? ""}</span>
    </div>
  );
}
