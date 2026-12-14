/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/unit-packages-installed.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadUnitPackagesInstalled {
  /**
   * @minItems 1
   * @maxItems 200
   */
  packages: [string, ...string[]];
}
