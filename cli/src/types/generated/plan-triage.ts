/* eslint-disable */
/**
 * Generated from factory/schema/contracts/plan-triage.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PlanTriage {
  schema_version: 1;
  kind: "software" | "research" | "unclear";
  reason: string;
  suggested_description?: string;
  /**
   * @minItems 1
   * @maxItems 5
   */
  questions?:
    | [string]
    | [string, string]
    | [string, string, string]
    | [string, string, string, string]
    | [string, string, string, string, string];
  /**
   * @minItems 1
   * @maxItems 5
   */
  assumptions?:
    | [
        {
          question: string;
          answer: string;
        }
      ]
    | [
        {
          question: string;
          answer: string;
        },
        {
          question: string;
          answer: string;
        }
      ]
    | [
        {
          question: string;
          answer: string;
        },
        {
          question: string;
          answer: string;
        },
        {
          question: string;
          answer: string;
        }
      ]
    | [
        {
          question: string;
          answer: string;
        },
        {
          question: string;
          answer: string;
        },
        {
          question: string;
          answer: string;
        },
        {
          question: string;
          answer: string;
        }
      ]
    | [
        {
          question: string;
          answer: string;
        },
        {
          question: string;
          answer: string;
        },
        {
          question: string;
          answer: string;
        },
        {
          question: string;
          answer: string;
        },
        {
          question: string;
          answer: string;
        }
      ];
}
