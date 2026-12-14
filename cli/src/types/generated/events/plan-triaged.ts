/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/plan-triaged.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadPlanTriaged {
  kind: "research" | "unclear";
  reason: string;
  description?: string;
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
