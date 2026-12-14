/* eslint-disable */
/**
 * Generated from factory/schema/contracts/pack.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

/**
 * This interface was referenced by `PackManifest`'s JSON-Schema
 * via the `definition` "setting_name".
 */
export type SettingName = string;

export interface PackManifest {
  schema_version: 1;
  id: string;
  version: string;
  engine: {
    min: string;
    max?: string;
  };
  tools?: {
    name: string;
    min_version?: string;
    optional?: boolean;
  }[];
  /**
   * @minItems 1
   */
  permissions: [string, ...string[]];
  oracles?: Oracle[];
  playbooks?: string[];
  policy_defaults?: string;
  adapters?: string[];
  panels?: string[];
  migrations?: string[];
  conformance?: string;
  settings_schema?: string;
  framework?: {
    name: string;
    version: string;
    as_of: string;
  };
  setup?: {
    /**
     * @minItems 1
     */
    requires: [SettingName, ...SettingName[]];
    not_applicable_when?: {
      setting: SettingName;
      equals: string;
    };
  };
  standard_work?: StandardWork[];
  documents?: Document[];
  documents_confirmed_by?: string;
  retention?: {
    evidence_days?: number;
    audit_days?: number;
  };
  controls?: Control[];
}
/**
 * This interface was referenced by `PackManifest`'s JSON-Schema
 * via the `definition` "oracle".
 */
export interface Oracle {
  id: string;
  /**
   * Always `pack.<pack-id>.<oracle-id>` (§12.3).
   */
  gate_id: string;
  entry: string;
  inputs: string[];
  evidence_schema: string;
  required_by_default: boolean;
  setting?: string;
  document?: string;
}
/**
 * This interface was referenced by `PackManifest`'s JSON-Schema
 * via the `definition` "standard_work".
 */
export interface StandardWork {
  id: string;
  title: string;
  file: string;
  /**
   * @minItems 1
   */
  labels: [string, ...string[]];
}
/**
 * This interface was referenced by `PackManifest`'s JSON-Schema
 * via the `definition` "document".
 */
export interface Document {
  id: string;
  title: string;
  template: string;
  /**
   * @minItems 1
   */
  covers: [SettingName, ...SettingName[]];
  evidence?: boolean;
}
/**
 * This interface was referenced by `PackManifest`'s JSON-Schema
 * via the `definition` "control".
 */
export interface Control {
  control_id: string;
  title: string;
  applies_when?: {
    changes_setting: SettingName | [SettingName, ...SettingName[]];
  };
  proven_by: {
    checks?: string[];
    attestations?: {
      rule_id: string;
      role: string;
    }[];
  };
}
