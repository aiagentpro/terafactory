/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/bootstrap-discovered.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadBootstrapDiscovered {
  /**
   * @maxItems 40
   */
  workspaces: {
    dir: string;
    stack: string;
    image?: string;
    install?: string;
    build?: string;
    test?: string;
    holdout: boolean;
  }[];
  toolchains: {
    name: string;
    version: string;
    source?: string;
  }[];
  services: {
    name: string;
    image: string;
  }[];
  system_packages: string[];
  env: {
    name: string;
    kind: "dummy" | "value" | "derived_from_service" | "external";
  }[];
  uncovered: string[];
}
