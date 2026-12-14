/* eslint-disable */
/**
 * Generated from factory/schema/contracts/index-repositories.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface IndexRepositories {
  schema_version: 1;
  /**
   * @minItems 1
   */
  repositories: [
    {
      path: string;
      name?: string;
      policy_ref?: string;
    },
    ...{
      path: string;
      name?: string;
      policy_ref?: string;
    }[]
  ];
}
