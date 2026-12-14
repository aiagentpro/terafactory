// A compliance pack on Settings (FR-REG-01..05): one of
// terafactory's own packs, switched on for the project, with what the
// project tells it as a form made from the pack's own settings schema, and
// what it adds: the checks that prove each control, the sign-offs it asks
// for and how long it keeps evidence. The loader validates the settings on
// save; this page only shapes them.

import type { JSX } from "preact";
import { useState } from "preact/hooks";
import type { SettingsPackOption } from "../../../cli/src/services/settings.ts";

/** The part of JSON Schema a pack's settings use. */
interface Schema {
  readonly type?: string;
  readonly $ref?: string;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly items?: Schema;
  readonly additionalProperties?: Schema | boolean;
  readonly $defs?: Readonly<Record<string, Schema>>;
}
type Value = Readonly<Record<string, unknown>>;

// A day is a day; a year is how retention is said.
const DAYS_A_YEAR = 365;
const REF = /^#\/\$defs\/(.+)$/;
// Retention under two years reads better in days (455 days, not "1 year").
const YEARS_FROM_DAYS = 2 * DAYS_A_YEAR;
const keptFor = (days: number): string => (days >= YEARS_FROM_DAYS ? `${Math.round(days / DAYS_A_YEAR)} years` : `${days} days`);

const words = (key: string): string => `${key[0]!.toUpperCase()}${key.slice(1).replace(/_/g, " ")}`;
const resolved = (s: Schema, root: Schema): Schema => (s.$ref ? root.$defs?.[REF.exec(s.$ref)?.[1] ?? ""] ?? {} : s);

/** `value` without what is empty: a blank text, an empty list or an object left with nothing, so an optional part left alone is not written. */
export function withoutEmpty(value: unknown): unknown {
  if (typeof value === "string") return value.trim() === "" ? undefined : value.trim();
  if (Array.isArray(value)) return value.length === 0 ? undefined : value;
  if (value && typeof value === "object") {
    const kept = Object.entries(value).map(([k, v]) => [k, withoutEmpty(v)] as const).filter(([, v]) => v !== undefined);
    return kept.length === 0 ? undefined : Object.fromEntries(kept);
  }
  return value;
}

/** A list of globs or names typed as one line, kept as typed until it is split. */
function ListInput({ id, value, onChange }: { id: string; value: readonly string[]; onChange: (next: string[]) => void }): JSX.Element {
  const [raw, setRaw] = useState(value.join(", "));
  return <input id={id} class="text-input mono" value={raw} placeholder="model/**, data/**" onInput={(e) => { const t = (e.target as HTMLInputElement).value; setRaw(t); onChange(t.split(",").map((x) => x.trim()).filter(Boolean)); }} />;
}

/** One setting of a pack, as its schema says it: a text, a number, a list, a group of settings, or named entries of one shape. */
function Field({ id, name, schema, root, value, required, onChange }: { id: string; name: string; schema: Schema; root: Schema; value: unknown; required: boolean; onChange: (next: unknown) => void }): JSX.Element {
  const s = resolved(schema, root);
  const label = `${words(name)}${required ? "" : " (optional)"}`;
  if (s.type === "object" && s.properties) {
    const v = (value ?? {}) as Value;
    return (
      <fieldset class="pack-group">
        <legend>{label}</legend>
        {Object.entries(s.properties).map(([k, sub]) => <Field key={k} id={`${id}-${k}`} name={k} schema={sub} root={root} value={v[k]} required={(s.required ?? []).includes(k)} onChange={(next) => onChange({ ...v, [k]: next })} />)}
      </fieldset>
    );
  }
  if (s.type === "object" && typeof s.additionalProperties === "object") {
    const entries = Object.entries((value ?? {}) as Value);
    const rename = (from: string, to: string): void => onChange(Object.fromEntries(entries.map(([k, x]) => [k === from ? to : k, x])));
    return (
      <fieldset class="pack-group">
        <legend>{label}</legend>
        {entries.map(([k, x], i) => (
          <div key={i} class="pack-entry" role="group" aria-label={`${words(name)} ${k || i + 1}`}>
            <span class="field"><label for={`${id}-${i}-name`}>Name</label><input id={`${id}-${i}-name`} class="text-input mono" value={k} onInput={(e) => rename(k, (e.target as HTMLInputElement).value)} /></span>
            <Field id={`${id}-${i}`} name={k || "entry"} schema={s.additionalProperties as Schema} root={root} value={x} required onChange={(next) => onChange(Object.fromEntries(entries.map(([kk, xx]) => [kk, kk === k ? next : xx])))} />
            <button type="button" class="link-button" onClick={() => onChange(Object.fromEntries(entries.filter(([kk]) => kk !== k)))}>{`Remove ${k || "this"}`}</button>
          </div>
        ))}
        <button type="button" class="link-button" disabled={entries.some(([k]) => k === "")} onClick={() => onChange({ ...Object.fromEntries(entries), "": {} })}>{`Add to ${words(name).toLowerCase()}`}</button>
      </fieldset>
    );
  }
  return (
    <span class="field">
      <label for={id}>{label}</label>
      {s.type === "array"
        ? <ListInput id={id} value={(value ?? []) as string[]} onChange={onChange} />
        : s.type === "number"
          ? <input id={id} class="text-input" type="number" step="any" value={typeof value === "number" ? value : ""} onInput={(e) => { const t = (e.target as HTMLInputElement).value; onChange(t === "" ? undefined : Number(t)); }} />
          : <input id={id} class="text-input mono" value={typeof value === "string" ? value : ""} onInput={(e) => onChange((e.target as HTMLInputElement).value)} />}
      {s.type === "array" && <span class="field__hint">Separate them with commas.</span>}
    </span>
  );
}

/** One of terafactory's own packs on Settings: its switch, and when on, its settings and what it adds. */
export function PackRow({ pack, on, required, value, onToggle, onChange }: { pack: SettingsPackOption; on: boolean; required: boolean; value: Value; onToggle: (on: boolean) => void; onChange: (next: Value) => void }): JSX.Element {
  const schema = (pack.settings_schema ?? null) as Schema | null;
  const signers = [...new Set(pack.controls.flatMap((c) => (c.sign_off ? [words(c.sign_off).toLowerCase()] : [])))];
  const id = `pack-${pack.id}`;
  return (
    <div class="pack-row" role="group" aria-label={pack.framework?.name ?? pack.id}>
      <label class="choice">
        <input type="checkbox" checked={on} disabled={required} onChange={(e) => onToggle((e.target as HTMLInputElement).checked)} />
        <span class="choice__text">
          <span class="choice__name">{pack.framework?.name ?? pack.id}</span>
          <span class="choice__hint">{`${pack.framework ? `${pack.framework.version}, read as of ${pack.framework.as_of}. ` : ""}${pack.controls.length} controls${required ? ". Required by your organization." : "."}`}</span>
        </span>
      </label>
      {on && (
        <div class="pack-row__body">
          {pack.needs.length > 0 && <p class="notice notice--wait" role="status">{`This project has no ${pack.needs.join(" and no ")} chosen, so the controls that need one are not proven and no change is certified. Scanners are chosen in agentic.config.yaml for now.`}</p>}
          {pack.unsigned_roles.length > 0 && <p class="notice notice--wait" role="status">{`No one in your organization signs as the ${pack.unsigned_roles.map((r) => words(r).toLowerCase()).join(" or the ")}, so every change this pack covers waits for a sign-off no one can give. An Admin gives the role in Organization, Members.`}</p>}
          {schema && Object.entries(schema.properties ?? {}).map(([k, sub]) => (
            <Field key={k} id={`${id}-${k}`} name={k} schema={sub} root={schema} value={value[k]} required={(schema.required ?? []).includes(k)} onChange={(next) => onChange({ ...value, [k]: next })} />
          ))}
          <details class="pack-row__adds">
            <summary>{`What it adds: ${pack.controls.length} controls${signers.length > 0 ? `, sign-offs by the ${signers.join(" and the ")}` : ""}${pack.retention_days ? `, evidence and the audit trail kept at least ${keptFor(pack.retention_days)}` : ""}`}</summary>
            <ul>
              {pack.controls.map((c) => <li key={c.id}><span>{c.title}</span><span class="muted">{c.sign_off ? ` Signed by the ${words(c.sign_off).toLowerCase()}.` : ` Proven by ${c.checks.join(", ")}.`}</span></li>)}
            </ul>
            <p class="field__hint">A pack records evidence for an assessment, per control and per revision. It never claims the project complies.</p>
          </details>
        </div>
      )}
    </div>
  );
}
