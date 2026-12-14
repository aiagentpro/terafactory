/* eslint-disable */
/**
 * Generated from factory/schema/contracts/tracker-available.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface TrackerAvailableIssues {
  ok: true;
  operation: "list_available";
  states: string[];
  issues: Issue[];
  truncated?: true;
}
export interface Issue {
  key: string;
  title: string;
  description: string | null;
  state: string;
  labels: string[];
  url: string | null;
  priority: number | null;
  updated_at: string | null;
  blocked_by: string[];
  blocker_states?: {
    [k: string]: string;
  };
  blocker_done?: string[];
  reporter?: string | null;
  assignees?: string[];
  type?: {
    kind: "story" | "bug" | "task" | "subtask" | "epic";
    name: string;
  };
  epic?: {
    key: string;
    title: string;
    url?: string | null;
  };
  sprint?: {
    id: string;
    name: string;
    state: "active" | "future" | "closed";
  };
}
