/* eslint-disable */
/**
 * Generated from factory/schema/contracts/signing-keyring.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface SigningKeyring {
  schema_version: 1;
  current: string;
  /**
   * @minItems 1
   */
  keys: [
    {
      key_id: string;
      public_key: string;
      valid_from: string;
      valid_until?: string;
      revoked: boolean;
    },
    ...{
      key_id: string;
      public_key: string;
      valid_from: string;
      valid_until?: string;
      revoked: boolean;
    }[]
  ];
}
