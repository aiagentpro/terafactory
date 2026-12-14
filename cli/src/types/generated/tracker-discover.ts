/* eslint-disable */
/**
 * Generated from factory/schema/contracts/tracker-discover.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface TrackerDiscovery {
  ok: true;
  operation: "discover";
  account: {
    id: string;
    name: string;
  };
  projects: {
    key: string;
    name: string;
  }[];
  project: string | null;
  statuses: {
    name: string;
    category: "new" | "indeterminate" | "done" | "undefined";
  }[];
}
