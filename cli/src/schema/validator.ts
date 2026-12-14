// Schema validator. Loads YAML schemas under factory/schema/ and validates artifacts
// against them. Used by CI (npm run validate-schemas), by the engine at
// runtime (every artifact write), and by tests (golden fixtures).
//
// Principle C — type safety is automatic when adapters and workflows produce
// schema-validated outputs.

import { readFileSync } from "node:fs";
import { join } from "node:path";
// ajv ships a type namespace + a runtime default. The interop dance below
// resolves both correctly under verbatimModuleSyntax + ESM.
import * as AjvNs from "ajv";
import * as AddFormatsNs from "ajv-formats";
import type { ValidateFunction, ErrorObject, Schema } from "ajv";

type AjvCtor = new (opts?: Record<string, unknown>) => {
  compileAsync: (schema: Schema) => Promise<ValidateFunction>;
};
type AddFormatsFn = (ajv: object) => void;

const AjvCtor: AjvCtor = (AjvNs as unknown as { default: AjvCtor }).default ??
  (AjvNs as unknown as AjvCtor);
const addFormats: AddFormatsFn = (AddFormatsNs as unknown as { default: AddFormatsFn }).default ??
  (AddFormatsNs as unknown as AddFormatsFn);
type AjvInstance = InstanceType<typeof AjvCtor>;
import { parse as parseYaml } from "yaml";
import { withSections } from "./sections.ts";

export interface ValidationFailure {
  readonly schema: string;
  readonly errors: readonly ErrorObject[];
}

export type ValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly failure: ValidationFailure };

// Per ADR-033, all shippable content lives under factory/.
const SCHEMA_DIR = join("factory", "schema");
const CONFIG_SCHEMA = "agentic.config.schema.yaml";

export class SchemaValidator {
  private readonly ajv: AjvInstance;
  private readonly cache = new Map<string, ValidateFunction>();

  constructor(repoRoot: string) {
    this.ajv = new AjvCtor({
      strict: true,
      allErrors: true,
      verbose: true,
      loadSchema: async (uri: string) => this.loadByUri(repoRoot, uri),
    }) as AjvInstance;
    addFormats(this.ajv as object);
    this.repoRoot = repoRoot;
  }

  private readonly repoRoot: string;

  async getValidator(schemaName: string): Promise<ValidateFunction> {
    const cached = this.cache.get(schemaName);
    if (cached) {
      return cached;
    }
    const schemaPath = join(this.repoRoot, SCHEMA_DIR, schemaName);
    const raw = readFileSync(schemaPath, "utf8");
    const parsed = parseYaml(raw) as Schema;
    const schema = schemaName === CONFIG_SCHEMA ? (withSections(parsed as Record<string, unknown>, this.repoRoot) as Schema) : parsed;
    const validate = await this.ajv.compileAsync(schema);
    this.cache.set(schemaName, validate);
    return validate;
  }

  /** Validates `payload` against a schema file outside the shipped schemas (a pack's evidence schema, design §12.3). */
  async validateFile(path: string, payload: unknown): Promise<ValidationResult> {
    let validate = this.cache.get(path);
    if (!validate) {
      validate = await this.ajv.compileAsync(parseYaml(readFileSync(path, "utf8")) as Schema);
      this.cache.set(path, validate);
    }
    return validate(payload) ? { ok: true } : { ok: false, failure: { schema: path, errors: validate.errors ?? [] } };
  }

  async validate(schemaName: string, payload: unknown): Promise<ValidationResult> {
    const validator = await this.getValidator(schemaName);
    if (validator(payload)) {
      return { ok: true };
    }
    return {
      ok: false,
      failure: {
        schema: schemaName,
        errors: validator.errors ?? [],
      },
    };
  }

  private loadByUri(repoRoot: string, uri: string): Promise<Schema> {
    // Resolve cross-schema $ref by matching against our known schema files.
    // Standard JSON Schema meta-schema URIs are handled by AJV internally;
    // returning {} lets AJV fall back to its built-in meta-schema for those.
    // Any other unrecognized URI is a hard error — silently returning {} would
    // turn a broken app-level $ref into "accept anything".
    const META_SCHEMA_PREFIXES = [
      "http://json-schema.org/",
      "https://json-schema.org/",
    ];
    if (META_SCHEMA_PREFIXES.some((p) => uri.startsWith(p))) {
      return Promise.resolve({} as Schema);
    }

    const known = ["agentic.config.schema.yaml", "epic-plan.schema.yaml", "contracts/vocabulary.schema.yaml"];
    const matched = known.find((k) => uri.endsWith(k));
    if (!matched) {
      return Promise.reject(new Error(`Schema $ref resolved to unknown URI: ${uri}. Add it to the known-schema list in validator.ts.`));
    }
    const schemaPath = join(repoRoot, SCHEMA_DIR, matched);
    const raw = readFileSync(schemaPath, "utf8");
    return Promise.resolve(parseYaml(raw) as Schema);
  }
}

export function formatValidationErrors(failure: ValidationFailure, payload?: unknown): string {
  const lines = [`Schema validation failed: ${failure.schema}`];
  for (const err of failure.errors) {
    const path = err.instancePath || "<root>";
    let suffix = "";
    if (payload !== undefined && err.instancePath) {
      const value = lookupByJsonPointer(payload, err.instancePath);
      if (value !== undefined) {
        suffix = ` (got: ${JSON.stringify(value)})`;
      }
    }
    if (err.params && Object.keys(err.params).length > 0) {
      suffix += ` [params: ${JSON.stringify(err.params)}]`;
    }
    lines.push(`  ${path}: ${err.message ?? "unknown error"}${suffix}`);
  }
  return lines.join("\n");
}

function lookupByJsonPointer(root: unknown, pointer: string): unknown {
  // Minimal RFC 6901 JSON Pointer lookup. AJV emits paths like
  // "/llm/api_key_env"; navigate the payload to surface the offending value.
  if (!pointer || pointer === "/") return root;
  const parts = pointer.split("/").slice(1).map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur: unknown = root;
  for (const part of parts) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

const SHARED = new Map<string, SchemaValidator>();

/** One validator per root, so its shipped schemas compile once per process rather than on every load. */
export function sharedSchemaValidator(repoRoot: string): SchemaValidator {
  let v = SHARED.get(repoRoot);
  if (!v) SHARED.set(repoRoot, (v = new SchemaValidator(repoRoot)));
  return v;
}
