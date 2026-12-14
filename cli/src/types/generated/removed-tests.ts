/* eslint-disable */
/**
 * Generated from factory/schema/contracts/removed-tests.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface RemovedTests {
  schema_version: 1;
  /**
   * @minItems 1
   */
  removed: [
    {
      file: string;
      criterion: string;
      why: string;
    },
    ...{
      file: string;
      criterion: string;
      why: string;
    }[]
  ];
}
