/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/unit-decomposed.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadUnitDecomposed {
  /**
   * @minItems 2
   */
  children: [
    {
      ref: string;
      key: string;
    },
    {
      ref: string;
      key: string;
    },
    ...{
      ref: string;
      key: string;
    }[]
  ];
  epics?: {
    title: string;
    /**
     * @minItems 1
     */
    keys: [string, ...string[]];
  }[];
  reading?: string;
  description?: string;
  stack?: {
    name: string;
    source: "declared" | "described" | "code" | "assumed";
  };
  revisions?: {
    key: string;
    revises: string;
    why: string;
  }[];
  plan_digest: string;
}
