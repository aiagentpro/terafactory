/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/inspection-finished.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadInspectionFinished {
  station: string;
  agent?: "codex" | "claude-code" | "cline" | "opencode" | "kimi-code" | "dsh";
  result: "written" | "failed";
  tests: string[];
  drafted_criteria: boolean;
  out_of_scope: string[];
  failure_mode?: string;
  detail?: string;
  /**
   * @maxItems 20
   */
  set_aside?:
    | []
    | [
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ]
    | [
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        },
        {
          line: number;
          why: string;
        }
      ];
  objection?: "builder" | "verification" | "stuck" | "test_error" | "repeated" | "environment" | "unsound";
  resumed?: boolean;
  cost?: {
    tokens_in: number;
    tokens_out: number;
    usd: number;
    /**
     * Where a cost's dollars came from — the agent's own report, or its tokens priced from policy's factory.rate_card.
     */
    usd_source?: "reported" | "rate_card";
  };
  duration_ms?: number;
}
