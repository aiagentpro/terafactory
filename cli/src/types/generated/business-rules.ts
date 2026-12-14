/* eslint-disable */
/**
 * Generated from factory/schema/contracts/business-rules.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export type BusinessRulesOfOneDomain = {
  schema_version: 1;
  domain: string;
  business_name?: string;
  revision: string;
  scope: {
    /**
     * @minItems 1
     */
    nodes: [Node, ...Node[]];
    entry_points?: Node[];
  };
  /**
   * @minItems 1
   */
  rules?: [Rule, ...Rule[]];
  non_business_literals?: {
    value: string;
    file: Path;
    line: number;
    reason: string;
  }[];
  non_business_nodes?: {
    node: Node;
    reason: string;
  }[];
  refusal?: {
    reason: "scope_unknown" | "sources_missing" | "language_unread" | "scope_too_large";
    detail: string;
  };
} & (
  | {
      rules: unknown;
      [k: string]: unknown;
    }
  | {
      refusal: unknown;
      [k: string]: unknown;
    }
);
/**
 * This interface was referenced by `undefined`'s JSON-Schema
 * via the `definition` "node".
 */
export type Node = string;
/**
 * This interface was referenced by `undefined`'s JSON-Schema
 * via the `definition` "path".
 */
export type Path = string;

/**
 * This interface was referenced by `undefined`'s JSON-Schema
 * via the `definition` "rule".
 */
export interface Rule {
  id: string;
  statement: string;
  kind: "calculation" | "validation" | "routing" | "state" | "data";
  conditions?: string[];
  /**
   * @minItems 1
   */
  evidence: [
    {
      node: Node;
      file: Path;
      lines: {
        start: number;
        end: number;
      };
      revision: string;
    },
    ...{
      node: Node;
      file: Path;
      lines: {
        start: number;
        end: number;
      };
      revision: string;
    }[]
  ];
  literals?: {
    value: string;
    file: Path;
    line: number;
    meaning?: string;
  }[];
  outputs?: Node[];
  confidence?: "high" | "medium" | "low";
  status: "drafted" | "evidence_verified" | "confirmed" | "disputed";
  scenarios?: {
    name: string;
    /**
     * @minItems 1
     */
    given: [string, ...string[]];
    when: string;
    /**
     * @minItems 1
     */
    then: [string, ...string[]];
  }[];
}
