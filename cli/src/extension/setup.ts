// What the open setup, survey and control plane ask of a legacy extension (ADR-121 D5): each is skipped when none is registered.

import type { StagedWork } from "../services/backlog.ts";
import type { LoadedConfig } from "../config/config-loader.ts";
import type { FloorControls } from "../floor/server.ts";
import type { Draft } from "../bootstrap/findings.ts";
import type { Readiness, ReadinessInput } from "../bootstrap/words.ts";
import type { TreeView } from "../services/repo-survey.ts";

/** What the survey needs of what an extension reads in a repository: the languages `project.languages` names; the extension's own survey type is structurally this one. */
export interface SurveyFound {
  readonly languages: readonly string[];
}

/** The part of an extension's index result that setup itself reads; the extension holds the rest. */
export interface IndexOutcome {
  readonly outcome: string;
  readonly revision: string;
}

/** How an extension builds what setup reads of a project; a test seam only the extension can call, since the request shape is its own. */
export type Indexer = (request: never) => Promise<IndexOutcome>;

/** What setup knows of what an extension indexed, and the event that records it. */
export interface Indexing {
  readonly result: IndexOutcome;
  /** The bootstrap event name it is recorded under. */
  readonly kind: string;
  readonly event: Readonly<Record<string, unknown>>;
}

/** What an extension's proof, without running the project, found. */
export interface Proving {
  /** Kept by the extension, handed back to its findings; the core never reads it. */
  readonly proof: unknown;
  readonly kind: string;
  readonly event: Readonly<Record<string, unknown>>;
  /** Whether it lets the project count as proven without running (outcome `static_proven`). */
  readonly proven: boolean;
}

/** An artefact uploaded for a project, as the floor lists it. */
export interface UploadRecord {
  readonly kind: string;
  readonly name: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly by: string;
}

export type UploadOutcome =
  | { readonly ok: true; readonly upload: UploadRecord }
  | { readonly ok: false; readonly reason: string; readonly detail: string };

export interface ImportOptions {
  /** "utf-8" for text already converted, or an EBCDIC code page by IBM's name. */
  readonly codePage: string;
  /** A fixed-block library's record length, for EBCDIC members transferred without line ends. */
  readonly recordLength?: number;
  /** "merge" adds and overwrites; "replace" also removes what the upload no longer holds. */
  readonly mode: "merge" | "replace";
  /** Under this folder of the repository; the archive's own paths otherwise. */
  readonly under?: string;
  readonly by: string;
  /** Why personal data the scan finds may stay (synthetic test values); refused without it. */
  readonly personalAccepted?: string;
  /** Only a zip, tar or tar.gz: a project starts from a whole library export, never one member. */
  readonly archiveOnly?: boolean;
  readonly now: Date;
}

export type ImportFailure = "import.unavailable" | "import.unreadable" | "import.not_archive" | "import.too_large" | "import.unsafe_path" | "import.code_page" | "import.secret" | "import.personal_data" | "import.empty" | "import.git_failed";

export type ImportResult =
  | { readonly ok: true; readonly commit: string; readonly files: number; readonly renamed: number; readonly removed: number; readonly sha256: string; readonly personal: readonly string[] }
  | { readonly ok: false; readonly failure_mode: ImportFailure; readonly detail: string; readonly where?: readonly string[] };

/** What a control plane hands the extension's controls: the project, and its tracker as the floor reads it now. */
export interface ControlsContext {
  readonly consumerRoot: string;
  readonly liveTracker: () => FloorControls["tracker"];
}

/** The settings fields an extension adds beside the core's, under its own names (a project's modernisation pair, for one). */
export interface SettingsExtension {
  /** The fields it shows for this config. */
  read(config: LoadedConfig): Readonly<Record<string, unknown>>;
  /** The config text with those of `input`'s fields it owns written in; the text unchanged when it owns none. */
  write(text: string, input: Readonly<Record<string, unknown>>): string;
  /** Why these values cannot stand, or undefined. */
  refuse(values: Readonly<Record<string, unknown>>): string | undefined;
}

export interface SetupExtension {
  /** The project settings it adds. */
  settings?: SettingsExtension;
  /** What the repository holds that the core does not read, or null when it holds none. */
  survey?(view: TreeView): SurveyFound | null;
  /** What it calls a repository it surveyed, in "A repository of …". */
  readonly surveyName?: string;
  /** One line for the survey: what `survey` found. */
  surveyLine?(found: SurveyFound): string;
  /** Builds or reuses what it reads of `base` when policy asks it to; undefined when policy names nothing or the base names no commit. */
  index?(o: { readonly root: string; readonly base: string; readonly config: LoadedConfig; readonly trace: string; readonly seam?: Indexer }): Promise<Indexing | undefined>;
  /** Whether policy has it index at all, so setup builds nothing when it does not. */
  indexes?(config: LoadedConfig): boolean;
  /** Proves a project that nothing here can run, without running it, from what `index` built. */
  prove?(o: { readonly root: string; readonly revision: string; readonly config: LoadedConfig; readonly traceId: string; readonly seam?: unknown }): Promise<Proving>;
  /** What its findings are drafted from, kept by it between `prove` and `drafts`. */
  findingContext?(o: { readonly indexed: IndexOutcome; readonly survey: SurveyFound | null; readonly proof: unknown; readonly staticProven: boolean; readonly root: string; readonly config: LoadedConfig }): unknown;
  /** What the index could not see, as setup findings. */
  drafts?(context: unknown): readonly Draft[];
  /** Finding kinds a gate raises as it runs, which a bootstrap's merge leaves as they are. */
  readonly raisedByGates?: ReadonlySet<string>;
  /** `configText` with its own config change applied, or undefined when the change is not its own. */
  applyChange?(configText: string, change: { readonly kind: string }): string | undefined;
  /** What a person reads of the bootstrap's state where the outcome is its own, or undefined. */
  readiness?(input: ReadinessInput): Readiness | undefined;
  /** The line a person reads for one of its events, null for none, undefined when the event is not its own. */
  progress?(event: string, detail: Readonly<Record<string, unknown>>): string | null | undefined;
  /** Which uploaded artefact kinds the project holds, so the findings that asked for them close. */
  uploadedKinds?(root: string): ReadonlySet<string>;
  listUploads?(root: string): readonly UploadRecord[];
  storeUpload?(root: string, kind: string, name: string, content: Buffer, by: string, now: Date): UploadOutcome;
  importSource?(root: string, name: string, content: Buffer, o: ImportOptions): ImportResult;
  /** The log of uploads, whose change the floor's live stream watches. */
  uploadLogPath?(root: string): string;
  /** The log of source imports, whose change the floor's live stream watches. */
  importLogPath?(root: string): string;
  /** Pairs the project at `cwd` with the one beside it that names it as its target, writing both sides' config; nothing when none does. */
  pair?(cwd: string): void;
  /** The staged work a ticket's text and labels say it is part of, which the backlog groups by. */
  workOf?(description: string | null | undefined, labels: readonly string[]): StagedWork | undefined;
  /** Facts for the narrative, from what it indexed, or undefined when it has none for this project. */
  narrativeFacts?(root: string, config: LoadedConfig, base: string): Promise<string[] | undefined>;
  /** The floor controls it adds: specs, names, seams, backlogs, disputes. */
  controls?(ctx: ControlsContext): Partial<FloorControls>;
  /** The project's own languages, as policy names them (`project.languages`), beyond the core's. */
  readonly languages?: readonly string[];
  /** The config text with what it read in the repository switched on, unless the project already chose. */
  withOn?(configText: string): string;
}
