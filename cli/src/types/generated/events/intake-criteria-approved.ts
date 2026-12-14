/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/intake-criteria-approved.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadIntakeCriteriaApproved {
  ticket: string;
  approved_by: string;
  approval?: "person" | "automatic";
  drafted_by: string | null;
  /**
   * @minItems 1
   * @maxItems 50
   */
  criteria: [
    {
      ac_id: string;
      line: string;
    },
    ...{
      ac_id: string;
      line: string;
    }[]
  ];
  /**
   * @maxItems 20
   */
  set_aside?:
    | []
    | [
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ]
    | [
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        },
        {
          line: number;
          text: string;
          why: string;
        }
      ];
}
