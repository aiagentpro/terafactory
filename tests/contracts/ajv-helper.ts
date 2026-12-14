// Shared ajv setup for the W1 contract-freeze test suites under
// tests/contracts/. Distinct from cli/src/schema/validator.ts, which
// validates the single consumer-facing agentic.config.yaml against a
// fixed, small schema set — these tests validate the frozen
// cross-component contracts in factory/schema/contracts/ against
// fixtures, and every schema in that directory can $ref every other
// one by filename.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
// Same interop dance as cli/src/schema/validator.ts: ajv's 2020-12 dialect
// subpath ships a type namespace + a runtime default that TS under
// NodeNext + esModuleInterop cannot resolve directly as a constructor.
import * as Ajv2020Ns from "ajv/dist/2020.js";
import * as AddFormatsNs from "ajv-formats";
import type { ValidateFunction, ErrorObject, Schema } from "ajv";

type Ajv2020Ctor = new (opts?: Record<string, unknown>) => {
  addSchema: (schema: Schema, key?: string) => unknown;
  getSchema: (key: string) => (ValidateFunction & { errors?: ErrorObject[] | null }) | undefined;
};
type AddFormatsFn = (ajv: object) => void;

const Ajv2020Ctor: Ajv2020Ctor = (Ajv2020Ns as unknown as { default: Ajv2020Ctor }).default ??
  (Ajv2020Ns as unknown as Ajv2020Ctor);
const addFormats: AddFormatsFn = (AddFormatsNs as unknown as { default: AddFormatsFn }).default ??
  (AddFormatsNs as unknown as AddFormatsFn);
export type Ajv2020Instance = InstanceType<typeof Ajv2020Ctor>;

const CONTRACTS_DIR = resolve(import.meta.dirname, "..", "..", "factory", "schema", "contracts");

function loadYamlSchema(absPath: string): unknown {
  return parseYaml(readFileSync(absPath, "utf8"));
}

function walkSchemaFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry);
    if (statSync(abs).isDirectory()) {
      out.push(...walkSchemaFiles(abs));
    } else if (entry.endsWith(".schema.yaml")) {
      out.push(abs);
    }
  }
  return out;
}

/**
 * Build an ajv instance with every schema under factory/schema/contracts/
 * (recursively, including events/) pre-registered. Relative $refs between
 * schemas (e.g. "../vocabulary.schema.yaml#/$defs/x" from events/*) resolve
 * via standard URI resolution against each schema's own absolute $id, since
 * every schema here declares one consistent with its real path. Each schema
 * is additionally registered under its path relative to CONTRACTS_DIR for
 * convenient lookup by compileContract().
 */
export function buildAjv(): Ajv2020Instance {
  const ajv = new Ajv2020Ctor({ strict: true, allErrors: true });
  addFormats(ajv);
  for (const abs of walkSchemaFiles(CONTRACTS_DIR)) {
    const relKey = abs.slice(CONTRACTS_DIR.length + 1).split("\\").join("/");
    const schema = loadYamlSchema(abs) as { $id?: string };
    ajv.addSchema(schema, relKey);
  }
  return ajv;
}

export function compileContract(ajv: Ajv2020Instance, relPath: string) {
  const ref = ajv.getSchema(relPath);
  if (!ref) throw new Error(`contract schema not registered: ${relPath}`);
  return ref;
}

export function readFixture(relPath: string): unknown {
  const path = resolve(import.meta.dirname, "..", "fixtures", "contracts", relPath);
  return JSON.parse(readFileSync(path, "utf8"));
}
