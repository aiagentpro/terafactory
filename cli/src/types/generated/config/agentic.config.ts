/* eslint-disable */
/**
 * Generated from factory/schema/agentic.config.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface TerafactoryProjectProfile {
  project: {
    name: string;
    tracker_key?: string;
    /**
     * The stack a new project is built on, as the Engineering Lead declares it (FR-GREEN-03): "TypeScript, Next.js and PostgreSQL". The walking skeleton, the first story planned from the project's description, is built on it; unset, the description's own stack or the simplest that fits.
     *
     */
    stack?: string;
    /**
     * @minItems 1
     */
    languages: [
      (
        | "typescript"
        | "javascript"
        | "python"
        | "go"
        | "rust"
        | "java"
        | "kotlin"
        | "ruby"
        | "csharp"
        | "php"
        | "swift"
        | "other"
      ),
      ...(
        | "typescript"
        | "javascript"
        | "python"
        | "go"
        | "rust"
        | "java"
        | "kotlin"
        | "ruby"
        | "csharp"
        | "php"
        | "swift"
        | "other"
      )[]
    ];
    default_base: string;
    tracker: "none" | "jira" | "linear" | "github" | "custom";
    tracker_issue_types?: {
      epic?: string;
      story?: string;
      task?: string;
      bug?: string;
      test?: string;
    };
    git_host: "none" | "github";
    deploy?: "none" | "vercel" | "fly" | "render" | "netlify" | "k8s" | "custom-url";
    observability?: "none" | "sentry" | "datadog" | "grafana" | "custom";
    secrets?: "env-file" | "vault" | "doppler" | "1password" | "ssm";
    notify?: "none" | "slack" | "discord" | "email" | "github-comment";
    environments?: {
      name: string;
      promote_from?: string;
      auto_promote_when?: "verify_pass" | "merge_to_main" | "qa_soak_complete" | "manual" | "pr_open";
      mode?: "auto" | "manual" | "two_person";
    }[];
    commands?: {
      [k: string]:
        | string
        | {
            run?: string;
            /**
             * @minItems 1
             */
            steps?: [
              {
                name: string;
                run: string;
                dir?: string;
                setup?: boolean;
              },
              ...{
                name: string;
                run: string;
                dir?: string;
                setup?: boolean;
              }[]
            ];
            env?: {
              [k: string]: string;
            };
            report?: {
              format: "junit-xml" | "tap" | "json-test-reporter" | "go-test";
              path: string;
            };
            narrow?: string;
            secrets?: string[];
            needs?: {
              name: string;
              host?: string;
              port: number;
              image?: string;
              container_port?: number;
              env?: {
                [k: string]: string;
              };
            }[];
          };
    };
  };
  factory?: {
    harness?: "none" | "codex" | "claude-code" | "cline" | "opencode" | "kimi-code" | "dsh" | "auto";
    autonomy?: "low" | "medium" | "high";
    allowed_commands?: string[];
    runner?: "local" | "docker" | "github-actions" | "kubernetes" | "fargate";
    records_branch?: string;
    models?: {
      [k: string]: {
        model?: string;
        reasoning_effort?: string;
      };
    };
    stations?: {
      schema_version: 1;
      builder?: {
        role?: string;
        harness?: "none" | "codex" | "claude-code" | "cline" | "opencode" | "kimi-code" | "dsh" | "auto";
        skill?: string;
        autonomy?: string;
        allowed_commands?: string[];
        write_scope?: string[];
        output?: "change" | "holdout_tests";
        model?: string;
        reasoning_effort?: string;
      };
      inspector?: {
        role?: string;
        harness?: "none" | "codex" | "claude-code" | "cline" | "opencode" | "kimi-code" | "dsh" | "auto";
        skill?: string;
        autonomy?: string;
        allowed_commands?: string[];
        write_scope?: string[];
        output?: "change" | "holdout_tests";
        setup_command?: string;
        time_limit_minutes?: number;
        max_tool_calls?: number;
        test_command?: string;
        secrets?: string[];
        /**
         * @minItems 1
         */
        test_commands?: [
          {
            files: string;
            run: string;
            dir?: string;
          },
          ...{
            files: string;
            run: string;
            dir?: string;
          }[]
        ];
        model?: string;
        reasoning_effort?: string;
      };
    };
    max_concurrent?: number;
    max_attempts?: number;
    repeat_failure_limit?: number;
    split_after_attempts?: number;
    ci_wait_minutes?: number;
    timeout_minutes?: number;
    budget?: {
      tokens_per_ticket?: number;
      usd_per_ticket?: number;
      max_tokens_per_run?: number;
      max_runtime_minutes?: number;
      max_cost_usd_per_run?: number;
    };
    rate_card?: {
      agent: "codex" | "claude-code" | "cline" | "opencode" | "kimi-code" | "dsh";
      model?: string;
      usd_per_million_input: number;
      usd_per_million_output: number;
    }[];
    auto_merge?: boolean;
    policy_changes?: "pull_request" | "direct";
    fallback?: ("codex" | "claude-code" | "cline" | "opencode" | "kimi-code" | "dsh")[];
    session_secrets?: string[];
    limit_cooldown_minutes?: number;
    commit_author?: "agent" | "repository";
    merge_queue?: "local" | "host";
    ready_filter?: string;
    assignee?: string;
    criteria_skill?: string;
    checks_skill?: string;
    narrative_skill?: string;
    wip_limits?: {
      per_station?: {
        [k: string]: number;
      };
      per_harness?: {
        [k: string]: number;
      };
    };
    halt_scope?: "unit" | "dependents" | "line";
    worktree?: {
      mirror_ignored_paths?: string[];
    };
  };
  runner?: {
    by_ticket_class?: {
      [k: string]: "local" | "docker" | "github-actions" | "kubernetes" | "fargate";
    };
    max_concurrent?: {
      [k: string]: number;
    };
    retain_halted?: boolean;
    docker?: {
      image?: string;
      env?: string[];
      egress?: string[];
      proxy_image?: string;
      cpus?: number;
      memory?: string;
      pids_limit?: number;
      disk?: string;
      cache?: boolean;
      deps?: boolean;
      engine_image?: string;
    };
    checks_container?: {
      image: string;
      proxy_image: string;
      egress?: string[];
      cache?: boolean;
    };
    github_actions?: {
      workflow?: string;
      cli?: string;
    };
    kubernetes?: {
      context?: string;
      namespace?: string;
      image?: string;
      env_secret?: string;
      egress_cidrs?: string[];
      cpu?: string;
      memory?: string;
    };
    fargate?: {
      region?: string;
      profile?: string;
      cluster?: string;
      task_definition?: string;
      container?: string;
      subnets?: string[];
      security_groups?: string[];
      bucket?: string;
      prefix?: string;
    };
    environment?: {
      schema_version: 1;
      system_packages?: string[];
      toolchains?: {
        name: "node" | "python" | "go" | "rust" | "java" | "dotnet" | "ruby" | "php";
        version: string;
        source?: string;
      }[];
      workspaces?: {
        dir: string;
        stack: string;
        image?: string;
        install?: {
          run: string;
          dir?: string;
          timeout_s?: number;
        };
        build?: {
          run: string;
          dir?: string;
          timeout_s?: number;
        };
        test?: {
          run: string;
          dir?: string;
          timeout_s?: number;
          report?: {
            format: "junit-xml" | "tap" | "json-test-reporter" | "go-test";
            path: string;
          };
        };
        holdout?: {
          files: string;
          run: string;
          dir?: string;
          canary?: string;
        };
      }[];
      services?: {
        name: string;
        image: string;
        container_port: number;
        port?: number;
        env?: {
          [k: string]: string;
        };
      }[];
      env?: {
        [k: string]: {
          kind: "dummy" | "value" | "derived_from_service" | "external";
          value?: string;
          service?: string;
          why?: string;
        };
      };
      provenance?: {
        derived_by?: "seed" | "agent" | "mixed";
        iterations?: number;
        base_revision?: string;
        recipe_digest?: string;
      };
    };
  };
  bootstrap?: {
    max_iterations?: number;
    max_wall_minutes?: number;
    step_timeout_minutes?: number;
    test_smoke_minutes?: number;
    test_soft_cut_minutes?: number;
    repair?: boolean;
    recommendations?: {
      mode?: "off" | "ask" | "auto_raise";
      auto_raise_min_severity?: "low" | "medium" | "high";
      max_stories_per_run?: number;
    };
  };
  certify?: {
    trusted_policy_ref?: string;
    required_gates?: string[];
    on_inconclusive?: "fail" | "not_certified";
    on_not_run?: "fail" | "not_certified";
    freshness_ttl_s?: number;
    refuse_unsigned?: boolean;
    criteria_missing?: "fail" | "allow";
    require_independent_inspection?: boolean;
    criteria_proof?: "named_test" | "independent";
    exceptions?: {
      two_person?: boolean;
    };
    ci_reports?: {
      [k: string]: {
        artifact: string;
        file: string;
        format: "junit-xml" | "tap" | "json-test-reporter" | "go-test";
      };
    };
    review?: {
      reviewer?: string;
      block_at?: "low" | "medium" | "high" | "critical";
      command?: string;
    };
  };
  release?: {
    health?: {
      signal_id: string;
      adapter: string;
      threshold: number;
      window_s?: number;
      soak_s?: number;
    }[];
    on_inconclusive_health?: "rollback" | "halt";
  };
  evidence?: {
    commit?: boolean;
    retention_days?: number;
  };
  signing?: {
    provider?: "none" | "ssh";
    keyring?: string;
  };
  audit?: {
    retention_days?: number;
  };
  floor?: {
    identity?: {
      [k: string]: unknown;
    };
    bind?: string;
    public_url?: string;
    projects?: {
      /**
       * The project's name on the floor.
       */
      id: string;
      /**
       * The repository root, relative to this one or absolute.
       */
      path: string;
      team: string;
    }[];
  };
  routing?: {
    window_days?: number;
    candidates?: string[];
    min_samples?: number;
    min_pass_rate?: number;
    explore?: boolean;
    max_cost_per_certified_usd?: number;
    ticket_classes?: {
      name: string;
      labels?: string[];
      files?: string[];
    }[];
  };
  telemetry?: {
    share?: boolean;
    endpoint?: string;
    share_classes?: string[];
    min_sample_size?: number;
    region?: string;
    allowed_regions?: string[];
  };
  context?: {
    guidance?: {
      file_chars?: number;
      total_chars?: number;
    };
    providers?: {
      id: string;
      kind: "mcp";
      command?: string;
      url?: string;
    }[];
  };
  packs?: {
    [k: string]: {
      version: string;
      source: string;
      install_path?: string;
      settings?: {
        [k: string]: unknown;
      };
      state?: "setting_up" | "on";
    };
  };
  skills?: {
    bmad?: {
      /**
       * Pinned bmad-method npm package version (semver).
       */
      version: string;
      /**
       * Directory in the consumer project where bmad installs.
       */
      install_path?: string;
      /**
       * Tool integrations to wire up (creates .claude/skills/, .agents/skills/, etc.).
       */
      tools?: ("claude-code" | "codex" | "cursor" | "github-copilot")[];
    };
    caveman?: {
      /**
       * Pinned caveman-shrink npm package version (semver).
       */
      version: string;
      /**
       * Directory in the consumer project where caveman skills install.
       */
      install_path?: string;
      /**
       * Tool integrations to wire up alongside caveman skills.
       */
      tools?: ("claude-code" | "codex" | "cursor" | "github-copilot")[];
    };
    /**
     * MCP-type installer. Adds codebase-memory-mcp as a devDependency and registers it in the consumer project's AGENTS.md ## MCP Servers section. Harnesses read AGENTS.md and developers configure their own MCP transport once — subsequent terafactory install calls are idempotent.
     *
     */
    "codebase-memory"?: {
      /**
       * Pinned codebase-memory-mcp npm package version (semver).
       */
      version: string;
      /**
       * Shell command the harness uses to launch the MCP server. Defaults to 'npx codebase-memory-mcp'. Override when using a local install or a different entrypoint.
       *
       */
      mcp_command?: string;
    };
    /**
     * Claude Code power-tool suite for the operator. terafactory install links _gstack/ to the globally-installed gstack (zero-copy) when the version matches, or git-clones garrytan/gstack as a fallback. Skills are available via `terafactory skill gstack:<name>` (e.g. gstack:investigate, gstack:review). Version format: gstack's own VERSION file string (e.g. "0.11.1.0") or "latest".
     *
     */
    gstack?: {
      /**
       * Pinned gstack version string from ~/.claude/skills/gstack/VERSION, or "latest" / "*" to accept any globally-installed version.
       *
       */
      version: string;
      /**
       * Directory in the consumer project where gstack skill symlinks land.
       */
      install_path?: string;
    };
  };
  /**
   * Security scanning gate configuration. See factory/adapters/security/CONTRACT.md.
   */
  security?: {
    sast?: "none" | "terafactory" | "semgrep" | "snyk" | "sonar";
    secrets?: "none" | "gitleaks" | "trivy";
    deps?: "none" | "trivy" | "snyk";
    /**
     * When true, high-severity SAST findings also trigger HALT verify_sast_critical.
     */
    halt_on_high?: boolean;
    /**
     * A required security.* gate FAILs on any finding at or above this severity.
     */
    fail_at?: "critical" | "high" | "medium" | "low";
    /**
     * SPDX ids a dependency may be under; set, a package the change adds under any other fails security.deps, naming its licence. Unset, licences are not looked up.
     */
    allowed_licences?: string[];
    /**
     * A dependency scan whose vulnerability database is older than this, or has none, decides nothing: INCONCLUSIVE scanner_db_stale, never PASS.
     */
    db_max_age_hours?: number;
    /**
     * Findings an Engineering Lead let stand (ADR-117): each by its fingerprint, so a change to the code it is in voids it. Read from the trusted policy only; a change can never add one.
     */
    exceptions?: {
      fingerprint: string;
      rule: string;
      file: string;
      reason: string;
      by: string;
      at: string;
    }[];
  };
  /**
   * Test adapter configuration. See factory/adapters/test/CONTRACT.md.
   */
  test?: {
    e2e?: "none" | "playwright";
    contract?: "none" | "schemathesis";
    /**
     * Path to OpenAPI/AsyncAPI spec file for contract testing (schemathesis).
     */
    api_spec?: string;
  };
  /**
   * Performance testing configuration. See factory/adapters/perf/CONTRACT.md.
   */
  perf?: {
    provider?: "none" | "k6";
    /**
     * Path to k6 smoke test script. Terafactory generates a default when absent.
     */
    smoke_script?: string;
    thresholds?: {
      p95_ms?: number;
      error_rate?: number;
    };
  };
  /**
   * Database migration adapter configuration. See factory/adapters/db/CONTRACT.md.
   */
  db?: {
    provider?: "none" | "atlas" | "flyway";
    /**
     * Path to migrations directory, relative to project root.
     */
    migrations_dir?: string;
  };
  /**
   * Container build/SBOM/sign configuration. See factory/adapters/container/CONTRACT.md.
   */
  container?: {
    provider?: "none" | "docker";
    /**
     * Base image name, e.g. myapp. Tag is derived at runtime.
     */
    image_name?: string;
    /**
     * Path to Dockerfile relative to project root.
     */
    dockerfile?: string;
  };
  /**
   * Web research adapter for plan and build agents.
   */
  research?: {
    /**
     * jina (default): free, no key required — fetches any URL via https://r.jina.ai/{url}. firecrawl: full-site crawl + search, requires FIRECRAWL_API_KEY env var. exa: semantic search, requires EXA_API_KEY env var.
     *
     */
    provider?: "none" | "jina" | "firecrawl" | "exa";
  };
}
