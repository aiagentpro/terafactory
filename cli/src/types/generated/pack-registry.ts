/* eslint-disable */
/**
 * Generated from factory/schema/contracts/pack-registry.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PackRegistryIndex {
  schema_version: 1;
  entries: {
    id: string;
    version: string;
    source: string;
    digest: string;
    engine: {
      min: string;
      max?: string;
    };
  }[];
  signature: {
    key_id: string;
    sig: string;
  };
}
