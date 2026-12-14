// A regulatory pack's setup (ADR-099, design.md §12.7): what the
// repository shows about the AI system, proposed as the pack's settings each
// with the file it was read from; the pack's documents drafted from its
// templates and those facts; and, per control, whether it is ready to be
// enforced. Reads one revision through git (or the working tree), never
// writes. A person confirms what is proposed; nothing here decides alone.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { languagesOf, SKIP_DIRS, stacksOf, type TreeView } from "../services/repo-survey.ts";
import type { PackManifest } from "../types/generated/pack.ts";
import { globsOf, settingAt } from "./load.ts";

/** One value setup proposes for the pack's settings, and where it read it. */
export interface Proposal {
  /** The dotted setting it fills, e.g. `system.model`. */
  readonly setting: string;
  readonly value: unknown;
  /** The file or files it was read from, in words. */
  readonly source: string;
}

/** What setup read of the system, for the documents' drafts. */
export interface SystemFacts {
  readonly languages: readonly string[];
  /** AI and ML libraries the manifests name, with the manifest. */
  readonly ai_libraries: readonly { readonly name: string; readonly file: string }[];
  /** Data files under the data paths, with rows and columns where they are tables. */
  readonly data_files: readonly { readonly path: string; readonly rows?: number; readonly columns?: readonly string[] }[];
  /** The evaluation report's numeric results, or null with no report. */
  readonly evaluation_results: Readonly<Record<string, number>> | null;
}

export interface SystemReading {
  readonly proposals: readonly Proposal[];
  readonly facts: SystemFacts;
}

// How deep setup looks for model, data and evaluation files: deeper is the project's own layout, which a person names.
const SCAN_DEPTH = 4;
// Files listed per data path, and a table's rows counted only below this size, so a large dataset is named, never read whole.
const DATA_FILES_MAX = 20;
const TABLE_BYTES_MAX = 2 * 1024 * 1024;
// A README paragraph long enough to say what the system is for, short enough to confirm at a glance.
const PURPOSE_MAX_CHARS = 600;

const MODEL_FILE = /\.(onnx|pt|pth|pkl|joblib|h5|keras|safetensors|gguf|tflite|pb|mlmodel|ckpt)$|(^|\/)weights[^/]*\.json$/i;
const MODEL_DIR = /^(models?|weights|checkpoints|artifacts)$/i;
const DATA_DIR = /^(data|datasets?|training[-_]?data)$/i;
const DATA_FILE = /\.(csv|tsv|parquet|jsonl|ndjson|arrow|feather|avro)$/i;
const EVAL_DIR = /^(evals?|evaluations?|benchmarks?)$/i;
const REPORT_FILE = /(^|\/)(results?|metrics|report|scores?)[^/]*\.json$/i;
const CODE_DIR = /^(src|app|lib|service|services|pkg|cmd|server)$/i;
// Metrics a system must not fall below, and those it must not rise above, by name.
const HIGHER_IS_BETTER = /accuracy|precision|recall|f1|auc|roc|robust|score|map|bleu|rouge|coverage/i;
const LOWER_IS_BETTER = /error|loss|latency|mse|mae|rmse|bias|disparity|fpr|fnr|drift/i;
const LOGGING_NAME = /log|audit|record|trace/i;
const OVERSIGHT_NAME = /oversight|override|human|intervene|kill.?switch|halt/i;
// Libraries that make a repository an AI system, as package managers name them.
const AI_LIBRARIES = [
  "torch", "pytorch", "tensorflow", "keras", "scikit-learn", "sklearn", "xgboost", "lightgbm", "catboost", "transformers", "sentence-transformers", "onnxruntime", "onnx",
  "jax", "statsmodels", "spacy", "langchain", "llama-index", "openai", "anthropic", "@anthropic-ai/sdk", "@tensorflow/tfjs", "@tensorflow/tfjs-node", "onnxruntime-node",
  "@xenova/transformers", "@huggingface/transformers", "ml-matrix", "brain.js", "gorgonia", "tch", "candle-core", "linfa",
];

/** The Annex III areas and the words that suggest each, for a proposal a person confirms. */
const CATEGORY_WORDS: readonly (readonly [string, RegExp])[] = [
  ["annex_iii_5b_creditworthiness", /\bcredit|creditworth|loan|lending|underwrit/i],
  ["annex_iii_4_employment", /\bhiring|recruit|applicant tracking|\bcv\b|résumé|resume screening|employee (?:evaluation|monitoring)|workforce/i],
  ["annex_iii_1_biometrics", /biometric|face recognition|facial recognition|fingerprint|emotion recognition/i],
  ["annex_iii_3_education", /\bexam|admission|student|grading|proctor|education/i],
  ["annex_iii_2_critical_infrastructure", /critical infrastructure|power grid|electricity|water supply|gas supply|traffic control|heating/i],
  ["annex_iii_5c_insurance", /\binsurance|premium pricing|actuar/i],
  ["annex_iii_5d_emergency_triage", /emergency call|dispatch|triage/i],
  ["annex_iii_5a_public_services", /public (?:assistance|benefit|service)|welfare|social security|healthcare eligibility/i],
  ["annex_iii_6_law_enforcement", /law enforcement|police|crime|recidivism|polygraph/i],
  ["annex_iii_7_migration", /migration|asylum|visa|border control/i],
  ["annex_iii_8_justice_democracy", /\bcourt\b|judicial|sentencing|election|voting/i],
];

/** Every Annex III area, Annex I and none, in words, for the person's pick. */
export const CATEGORY_TITLES: Readonly<Record<string, string>> = {
  annex_iii_1_biometrics: "Annex III 1: biometrics",
  annex_iii_2_critical_infrastructure: "Annex III 2: critical infrastructure",
  annex_iii_3_education: "Annex III 3: education and vocational training",
  annex_iii_4_employment: "Annex III 4: employment and workers' management",
  annex_iii_5a_public_services: "Annex III 5(a): essential public services and benefits",
  annex_iii_5b_creditworthiness: "Annex III 5(b): creditworthiness and credit scores",
  annex_iii_5c_insurance: "Annex III 5(c): life and health insurance risk and pricing",
  annex_iii_5d_emergency_triage: "Annex III 5(d): emergency call evaluation and triage",
  annex_iii_6_law_enforcement: "Annex III 6: law enforcement",
  annex_iii_7_migration: "Annex III 7: migration, asylum and border control",
  annex_iii_8_justice_democracy: "Annex III 8: administration of justice and democratic processes",
  annex_i_product: "Annex I: a safety component of a product under Union harmonisation law",
  none: "None of these: not a high-risk AI system",
};

const at = (dir: string, name: string): string => (dir === "." ? name : `${dir}/${name}`);

/** Every file under `dir` to `depth`, skipping what the survey skips. */
function filesUnder(view: TreeView, dir: string, depth: number): string[] {
  if (depth < 0 || !view.isDir(dir)) return [];
  return view.list(dir).flatMap((e) => {
    if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) return [];
    return e.dir ? filesUnder(view, at(dir, e.name), depth - 1) : [at(dir, e.name)];
  });
}

/** The folders under `dir` to `depth` whose name matches. */
function dirsNamed(view: TreeView, dir: string, name: RegExp, depth: number): string[] {
  if (depth < 0 || !view.isDir(dir)) return [];
  return view.list(dir).filter((e) => e.dir && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name)).flatMap((e) => {
    const path = at(dir, e.name);
    return name.test(e.name) ? [path] : dirsNamed(view, path, name, depth - 1);
  });
}

const globFor = (path: string, isDir: boolean): string => (isDir ? `${path}/**` : path);

/** The first README paragraph that says something, as plain text. */
function readmePurpose(view: TreeView): { readonly text: string; readonly file: string } | null {
  const file = ["README.md", "readme.md", "README.rst", "README.txt", "README"].find((f) => view.isFile(f));
  if (!file) return null;
  const paragraphs = view.read(file).split(/\n\s*\n/).map((p) => p.trim())
    .filter((p) => p !== "" && !/^(#|!\[|\[!\[|<|```|\||-{3,}|={3,})/.test(p));
  const first = paragraphs[0];
  if (!first) return null;
  const text = first.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[`*_]/g, "").replace(/\s+/g, " ").trim();
  return text === "" ? null : { text: text.length > PURPOSE_MAX_CHARS ? `${text.slice(0, PURPOSE_MAX_CHARS - 1)}…` : text, file };
}

/** Scripts and test files whose names say they test `name`, as commands to run them. */
function checksNamed(view: TreeView, name: RegExp): { readonly command: string; readonly file: string }[] {
  const found: { command: string; file: string }[] = [];
  if (view.isFile("package.json")) {
    try {
      const scripts = (JSON.parse(view.read("package.json")) as { scripts?: Record<string, string> }).scripts ?? {};
      const runner = view.isFile("pnpm-lock.yaml") ? "pnpm" : view.isFile("yarn.lock") ? "yarn" : "npm run";
      for (const key of Object.keys(scripts).filter((k) => /test/i.test(k) && name.test(k))) found.push({ command: `${runner} ${key}`, file: `package.json (scripts.${key})` });
    } catch {
      // A package.json that is not JSON shows no scripts; the survey reports it elsewhere.
    }
  }
  if (view.isFile("Makefile")) {
    for (const m of view.read("Makefile").matchAll(/^([A-Za-z0-9_.-]+):/gm)) if (/test/i.test(m[1]!) && name.test(m[1]!)) found.push({ command: `make ${m[1]}`, file: `Makefile (${m[1]})` });
  }
  for (const f of filesUnder(view, ".", SCAN_DEPTH).filter((p) => /(^|\/)test_[^/]*\.py$|_test\.py$/.test(p) && name.test(p.split("/").at(-1)!))) {
    found.push({ command: `python -m pytest ${f}`, file: f });
  }
  return found;
}

/** The AI libraries the repository's manifests name. */
function aiLibraries(view: TreeView): { name: string; file: string }[] {
  const out: { name: string; file: string }[] = [];
  const named = (text: string, file: string, split: RegExp): void => {
    const words = new Set(text.split(split).map((w) => w.trim().toLowerCase()).filter(Boolean));
    for (const lib of AI_LIBRARIES) if (words.has(lib)) out.push({ name: lib, file });
  };
  for (const f of filesUnder(view, ".", 2)) {
    const base = f.split("/").at(-1)!;
    if (base === "package.json") {
      try {
        const p = JSON.parse(view.read(f)) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
        named(Object.keys({ ...p.dependencies, ...p.devDependencies }).join("\n"), f, /\n/);
      } catch {
        // Not JSON: no libraries read from it.
      }
    } else if (/^requirements[^/]*\.txt$|^pyproject\.toml$|^Pipfile$|^go\.mod$|^Cargo\.toml$|^pom\.xml$|^build\.gradle(\.kts)?$/.test(base)) {
      named(view.read(f), f, /[\s"'=<>~!,;[\]()]+/);
    }
  }
  return out.filter((l, i) => out.findIndex((o) => o.name === l.name) === i);
}

/** A table file's rows and header, when it is small enough to read. */
function tableShape(view: TreeView, path: string): { rows?: number; columns?: string[] } {
  if (!/\.(csv|tsv)$/i.test(path)) return {};
  let text: string;
  try {
    text = view.read(path);
  } catch {
    return {};
  }
  if (text.length > TABLE_BYTES_MAX) return {};
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  const sep = path.toLowerCase().endsWith(".tsv") ? "\t" : ",";
  return lines.length > 0 ? { rows: lines.length - 1, columns: lines[0]!.split(sep).map((c) => c.trim()).slice(0, 30) } : {};
}

/** The report's numeric results, top level only, or null when it is not a JSON object. */
function reportResults(view: TreeView, path: string): Record<string, number> | null {
  try {
    const r = JSON.parse(view.read(path)) as unknown;
    if (!r || typeof r !== "object" || Array.isArray(r)) return null;
    const numbers = Object.entries(r as Record<string, unknown>).filter(([, v]) => typeof v === "number" && Number.isFinite(v)) as [string, number][];
    return numbers.length > 0 ? Object.fromEntries(numbers) : null;
  } catch {
    return null;
  }
}

/** Thresholds at today's results: what the system must not get worse than (ADR-099 D2). */
export function thresholdsFrom(results: Readonly<Record<string, number>>): Record<string, { min?: number; max?: number }> {
  return Object.fromEntries(Object.entries(results).flatMap(([metric, value]): [string, { min?: number; max?: number }][] => (LOWER_IS_BETTER.test(metric) ? [[metric, { max: value }]] : HIGHER_IS_BETTER.test(metric) ? [[metric, { min: value }]] : [])));
}

/**
 * Reads the AI system from one revision of the repository: what each of the
 * pack's settings should be, with the file it came from, and the facts the
 * documents are drafted from. A setting nothing in the repository suggests
 * is not proposed.
 */
export function readSystem(view: TreeView): SystemReading {
  const proposals: Proposal[] = [];
  const purpose = readmePurpose(view);
  const words = `${purpose?.text ?? ""}\n${view.isFile("package.json") ? view.read("package.json") : ""}`;
  const category = CATEGORY_WORDS.find(([, re]) => re.test(words));
  if (purpose) proposals.push({ setting: "classification.purpose", value: purpose.text, source: `${purpose.file}, its first paragraph` });
  if (category) {
    proposals.push({ setting: "classification.category", value: category[0], source: `${purpose?.file ?? "package.json"}, which says "${words.match(category[1])![0]}"` });
  }
  const all = filesUnder(view, ".", SCAN_DEPTH);
  const modelDirs = dirsNamed(view, ".", MODEL_DIR, SCAN_DEPTH - 1);
  const modelFiles = all.filter((f) => MODEL_FILE.test(f) && !modelDirs.some((d) => f.startsWith(`${d}/`)));
  const model = [...modelDirs.map((d) => globFor(d, true)), ...modelFiles];
  if (model.length > 0) proposals.push({ setting: "system.model", value: model, source: [...modelDirs.map((d) => `${d}/`), ...modelFiles].slice(0, 5).join(", ") });
  const dataDirs = dirsNamed(view, ".", DATA_DIR, SCAN_DEPTH - 1);
  if (dataDirs.length > 0) proposals.push({ setting: "system.data", value: dataDirs.map((d) => globFor(d, true)), source: dataDirs.map((d) => `${d}/`).join(", ") });
  const codeDirs = view.list(".").filter((e) => e.dir && CODE_DIR.test(e.name)).map((e) => e.name);
  if (codeDirs.length > 0) proposals.push({ setting: "system.code", value: codeDirs.map((d) => globFor(d, true)), source: codeDirs.map((d) => `${d}/`).join(", ") });
  const evalDirs = dirsNamed(view, ".", EVAL_DIR, SCAN_DEPTH - 1);
  if (evalDirs.length > 0) proposals.push({ setting: "system.evaluations", value: evalDirs.map((d) => globFor(d, true)), source: evalDirs.map((d) => `${d}/`).join(", ") });
  const report = all.find((f) => REPORT_FILE.test(f) && evalDirs.some((d) => f.startsWith(`${d}/`))) ?? all.find((f) => REPORT_FILE.test(f) && /eval/i.test(f));
  const results = report ? reportResults(view, report) : null;
  const thresholds = results ? thresholdsFrom(results) : {};
  if (report && Object.keys(thresholds).length > 0) {
    proposals.push({ setting: "evaluations", value: { report, thresholds }, source: `${report}, today's results as the thresholds` });
  }
  const logging = checksNamed(view, LOGGING_NAME)[0];
  if (logging) proposals.push({ setting: "event_logging", value: { command: logging.command }, source: logging.file });
  const oversight = checksNamed(view, OVERSIGHT_NAME)[0];
  if (oversight) proposals.push({ setting: "human_oversight", value: { command: oversight.command }, source: oversight.file });
  const dataFiles = all.filter((f) => DATA_FILE.test(f) && dataDirs.some((d) => f.startsWith(`${d}/`))).slice(0, DATA_FILES_MAX).map((path) => ({ path, ...tableShape(view, path) }));
  return { proposals, facts: { languages: languagesOf(stacksOf(view)), ai_libraries: aiLibraries(view), data_files: dataFiles, evaluation_results: results } };
}

/** `settings` with every proposal applied over what is not set yet; a value the project already gave is kept. */
export function withProposals(settings: Readonly<Record<string, unknown>>, proposals: readonly Proposal[]): Record<string, unknown> {
  const out = structuredClone(settings) as Record<string, unknown>;
  for (const p of proposals) {
    if (settingAt(out, p.setting) !== undefined) continue;
    const path = p.setting.split(".");
    let node = out;
    for (const k of path.slice(0, -1)) node = (node[k] ??= {}) as Record<string, unknown>;
    node[path.at(-1)!] = structuredClone(p.value);
  }
  return out;
}

const list = (xs: readonly string[] | undefined, none: string): string => (xs && xs.length > 0 ? xs.map((x) => `\`${x}\``).join(", ") : none);

/** The values a template's `{{name}}` placeholders take, from the settings and what setup read. */
export function templateValues(project: string, settings: Readonly<Record<string, unknown>>, facts: SystemFacts, today: string): Record<string, string> {
  const g = (name: string): readonly string[] | undefined => globsOf(settings, [name]);
  const thresholds = (settings.evaluations as { thresholds?: Record<string, { min?: number; max?: number }> } | undefined)?.thresholds;
  const category = (settingAt(settings, "classification.category") as string | undefined) ?? "";
  const command = (k: string): string => {
    const c = (settings[k] as { command?: string } | undefined)?.command;
    return c ? `\`${c}\` passes on every change` : "[to confirm: no test of this was found; name the command that tests it]";
  };
  return {
    project,
    date: today,
    provider: (() => {
      const p = settings.provider as { name?: string; contact?: string } | undefined;
      return p?.name && p.contact ? `${p.name} (${p.contact})` : "[to confirm: the provider's name, address and contact]";
    })(),
    purpose: (settingAt(settings, "classification.purpose") as string | undefined) ?? "[to confirm: the system's intended purpose]",
    category: CATEGORY_TITLES[category] ?? "[to confirm: the Annex III area]",
    model_paths: list(g("system.model"), "[to confirm: where the model is]"),
    data_paths: list(g("system.data"), "[to confirm: where the data is]"),
    code_paths: list(g("system.code"), "[to confirm: where the code is]"),
    evaluation_paths: list(g("system.evaluations"), "[to confirm: where the evaluations are]"),
    languages: facts.languages.length > 0 ? facts.languages.join(", ") : "[to confirm]",
    ai_libraries: facts.ai_libraries.length > 0 ? facts.ai_libraries.map((l) => `${l.name} (${l.file})`).join(", ") : "none named in the manifests; the model is the project's own",
    data_files: facts.data_files.length > 0
      ? facts.data_files.map((f) => `- \`${f.path}\`${f.rows !== undefined ? `: ${f.rows} rows` : ""}${f.columns ? `, columns ${f.columns.map((c) => `\`${c}\``).join(", ")}` : ""}`).join("\n")
      : "[to confirm: the datasets the system is trained, validated and tested on]",
    evaluation_results: facts.evaluation_results ? Object.entries(facts.evaluation_results).map(([k, v]) => `${k} ${v}`).join(", ") : "[to confirm: no evaluation report was found]",
    thresholds: thresholds && Object.keys(thresholds).length > 0
      ? Object.entries(thresholds).map(([k, t]) => `${k}${t.min !== undefined ? ` at least ${t.min}` : ""}${t.max !== undefined ? ` at most ${t.max}` : ""}`).join("; ")
      : "[to confirm: the evaluation thresholds]",
    logging_check: command("event_logging"),
    oversight_check: command("human_oversight"),
  };
}

/** A template with its placeholders filled; an unknown placeholder is left for a person to see. */
export function renderTemplate(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (whole, key: string) => values[key] ?? whole);
}

/** The pack's template for one of its documents. */
export function documentTemplate(packDir: string, manifest: PackManifest, documentId: string): string {
  const d = (manifest.documents ?? []).find((x) => x.id === documentId);
  if (!d) throw new Error(`pack ${manifest.id} declares no document ${documentId}`);
  return readFileSync(join(packDir, d.template), "utf8");
}

/** One line of the setup checklist: a control or a setting every control needs, and what it still lacks. */
export interface ReadinessLine {
  readonly id: string;
  readonly title: string;
  readonly live: boolean;
  /** What is missing, in words; empty when live. */
  readonly needs: readonly string[];
}

export interface Readiness {
  /** False when the project said the pack does not apply (setup.not_applicable_when). */
  readonly applies: boolean;
  readonly lines: readonly ReadinessLine[];
  /** Every line live: the pack may be turned on. */
  readonly ready: boolean;
}

/** What readiness needs to know beyond the settings: the documents, the roles, the scanners. */
export interface ReadinessContext {
  /** Whether a kept document has a version a person confirmed. */
  readonly documentConfirmed: (documentId: string) => boolean;
  /** The sign-off roles someone in the organization holds; undefined where there is no one to ask. */
  readonly signOffRoles: readonly string[] | undefined;
  /** The scanner chosen for each security gate (security.deps, …), `none` when none. */
  readonly scanners: Readonly<Record<string, string>>;
}

const SCANNER_WORDS: Readonly<Record<string, string>> = { deps: "a dependency scanner", secrets: "a secret scanner", sast: "a static analysis scanner" };
const words = (name: string): string => name.replace(/[._]/g, " ");

/**
 * Whether each of the pack's controls can be enforced (ADR-099 D1): every
 * setting its oracles read is given, every document it checks is confirmed
 * or named in the repository, every scanner it needs is chosen and someone
 * holds every role that signs it; with one line first for the settings every
 * control needs.
 */
export function readiness(manifest: PackManifest, settings: Readonly<Record<string, unknown>>, ctx: ReadinessContext): Readiness {
  const na = manifest.setup?.not_applicable_when;
  if (na && settingAt(settings, na.setting) === na.equals) return { applies: false, lines: [], ready: false };
  const required = (manifest.setup?.requires ?? []).map((name) => {
    const missing = settingAt(settings, name) === undefined;
    return { id: `setting:${name}`, title: name === "classification" ? "What the system is for, and its Annex III area" : name === "system" ? "Where the model, data, code and evaluations are" : name === "provider" ? "Who places the system on the market" : words(name), live: !missing, needs: missing ? [`the ${words(name)}`] : [] };
  });
  const oracles = new Map((manifest.oracles ?? []).map((o) => [o.gate_id, o]));
  const documents = new Map((manifest.documents ?? []).map((d) => [d.id, d]));
  const controls = (manifest.controls ?? []).map((c) => {
    const needs: string[] = [];
    for (const gate of c.proven_by.checks ?? []) {
      const o = oracles.get(gate);
      const scanner = /^security\.(deps|secrets|sast)$/.exec(gate)?.[1];
      if (o?.setting && settingAt(settings, o.setting) === undefined) needs.push(o.setting === "evaluations" ? "an evaluation report and its thresholds" : `the command that tests ${words(o.setting)}`);
      if (o?.document) {
        const own = (settings[o.document] as { document?: string } | undefined)?.document;
        if (!own && !ctx.documentConfirmed(o.document)) needs.push(`the ${documents.get(o.document)?.title ?? words(o.document)} confirmed`);
      }
      if (scanner && (ctx.scanners[scanner] ?? "none") === "none") needs.push(SCANNER_WORDS[scanner]!);
    }
    for (const a of c.proven_by.attestations ?? []) {
      if (ctx.signOffRoles !== undefined && !ctx.signOffRoles.includes(a.role)) needs.push(`someone who signs as ${words(a.role)}`);
    }
    return { id: c.control_id, title: c.title, live: needs.length === 0, needs: [...new Set(needs)] };
  });
  const lines = [...required, ...controls];
  return { applies: true, lines, ready: lines.every((l) => l.live) };
}
