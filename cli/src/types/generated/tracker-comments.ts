/* eslint-disable */
/**
 * Generated from factory/schema/contracts/tracker-comments.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface TrackerComments {
  ok: true;
  schema_version: 1;
  operation: "list_comments";
  issue_key: string;
  comments: Comment[];
  truncated?: boolean;
}
/**
 * This interface was referenced by `TrackerComments`'s JSON-Schema
 * via the `definition` "comment".
 */
export interface Comment {
  id: string;
  author: string | null;
  author_name?: string | null;
  created_at: string;
  body: string;
}
