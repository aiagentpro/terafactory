// Runtime validator for the frozen cross-component contracts under
// factory/schema/contracts/ (design.md §15). Synchronous so a persisted
// document can be checked on the same code path that reads or writes it.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
// Same interop dance as validator.ts: ajv's 2020-12 subpath ships a type
// namespace plus a runtime default that NodeNext cannot use as a constructor.
import * as Ajv2020Ns from "ajv/dist/2020.js";
import * as AddFormatsNs from "ajv-formats";
import type { ErrorObject, Schema, ValidateFunction } from "ajv";

import { factoryDir } from "../adapters/loader.ts";

type Ajv2020Ctor = new (opts?: Record<string, unknown>) => {
  addSchema: (schema: Schema, key?: string) => unknown;
  getSchema: (key: string) => ValidateFunction | undefined;
};
type AddFormatsFn = (ajv: object) => void;

const Ajv2020: Ajv2020Ctor = (Ajv2020Ns as unknown as { default: Ajv2020Ctor }).default ??
  (Ajv2020Ns as unknown as Ajv2020Ctor);
const addFormats: AddFormatsFn = (AddFormatsNs as unknown as { default: AddFormatsFn }).default ??
  (AddFormatsNs as unknown as AddFormatsFn);

export type ContractCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly errors: readonly ErrorObject[] };

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry);
    if (statSync(abs).isDirectory()) out.push(...walk(abs));
    else if (entry.endsWith(".schema.yaml")) out.push(abs);
  }
  return out;
}

/** Validates payloads against contract schemas addressed by their path under contracts/, e.g. `evidence-record.schema.yaml`. */
export class ContractValidator {
  private readonly ajv: InstanceType<Ajv2020Ctor>;

  constructor(contractsDir: string = join(factoryDir(), "schema", "contracts")) {
    this.ajv = new Ajv2020({ strict: true, allErrors: true });
    addFormats(this.ajv);
    for (const abs of walk(contractsDir)) {
      const key = abs.slice(contractsDir.length + 1).split("\\").join("/");
      this.ajv.addSchema(parseYaml(readFileSync(abs, "utf8")) as Schema, key);
    }
  }

  /** Whether a schema is registered under `contract` — lets a caller treat a missing per-type schema as its own error. */
  has(contract: string): boolean {
    return this.ajv.getSchema(contract) !== undefined;
  }

  check(contract: string, payload: unknown): ContractCheck {
    const validate = this.ajv.getSchema(contract);
    if (!validate) throw new Error(`contract schema not registered: ${contract}`);
    return validate(payload) ? { ok: true } : { ok: false, errors: validate.errors ?? [] };
  }
}

let shared: ContractValidator | undefined;

/** Process-wide validator; schemas are compiled once. */
export function contractValidator(): ContractValidator {
  shared ??= new ContractValidator();
  return shared;
}

/** One-line rendering of ajv errors for typed error details. */
export function describeContractErrors(errors: readonly ErrorObject[]): string {
  return errors.map((e) => `${e.instancePath || "<root>"} ${e.message ?? "invalid"}`).join("; ");
}
