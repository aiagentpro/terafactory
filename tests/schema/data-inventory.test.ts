// (FR-REG-06): the data inventory covers every field of the session
// provenance record and of the shared telemetry export; a person's name and
// email in a ticket reach the run directory (the customer's repository) but
// never the provenance record, which keeps only digests; and retention
// removes what the inventory says it removes. Telemetry's no-code and
// region rules are tests/routing/share.test.ts.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { runAuditCommand } from "../../cli/src/cli/audit.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

type Schema = { properties?: Record<string, Schema>; items?: Schema; type?: string | string[]; $ref?: string };

/** Every leaf field of a schema, as the inventory names it: dotted, `[]` for array items. */
function leaves(node: Schema, path = ""): string[] {
  if (node.properties) return Object.entries(node.properties).flatMap(([k, v]) => leaves(v, path ? `${path}.${k}` : k));
  if (node.items?.properties) return leaves(node.items, `${path}[]`);
  return [path];
}

const INVENTORY = readFileSync(join(REPO_ROOT, "docs", "data-inventory.md"), "utf8");
const section = (title: string): string => INVENTORY.slice(INVENTORY.indexOf(`## ${title}`)).split("\n## ")[0]!;
const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");

describe("the data inventory (KT-146)", () => {
  for (const [schema, title] of [["provenance", "Session provenance record"], ["telemetry", "Shared telemetry (opt-in)"]] as const) {
    it(`has a row, with purpose and personal-data status, for every ${schema} field`, () => {
      const fields = leaves(parseYaml(readFileSync(join(REPO_ROOT, "factory", "schema", "contracts", `${schema}.schema.yaml`), "utf8")) as Schema);
      assert.ok(fields.length > 5);
      const rows = section(title).split("\n").filter((l) => l.startsWith("| `"));
      for (const f of fields) {
        const row = rows.find((r) => r.startsWith(`| \`${f}\` |`));
        assert.ok(row, `${schema}.${f} is not in docs/data-inventory.md`);
        const cells = row.split("|").map((c) => c.trim());
        assert.ok(cells[2] && cells[3], `${schema}.${f} needs a purpose and whether it is personal data`);
      }
    });
  }

  it("keeps a person named in a ticket out of the provenance record; only digests bind the prompt and transcript", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Refund Alice Moreau alice@example.com\n\n## Done\n");
      spawnSync("git", ["commit", "-qam", "ticket"], { cwd: f.root });
      const none = new NoneHarnessClient();
      const agent: HarnessClient = {
        run: async (u, w, p, d) => {
          writeFileSync(join(w, "built.txt"), "ok\n");
          return none.run(u, w, p, d);
        },
        resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
      };
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });
      const runs = join(runtimeDir(f.root), "runs");
      const attempt = join(runs, readdirSync(runs)[0]!, "attempts", "CERT-1", "1");
      const record = readFileSync(join(attempt, readdirSync(attempt).find((x) => x.startsWith("provenance-attempt-"))!), "utf8");
      assert.ok(!/alice|Moreau/i.test(record), "the record names no person");
      assert.match(record, /"prompt_digest":"sha256:[0-9a-f]{64}"/);
      assert.match(readFileSync(join(attempt, "prompt.md"), "utf8"), /alice@example\.com/, "the prompt itself stays in the run directory, in the customer's repository");
    } finally {
      f.cleanup();
    }
  });

  it("removes reconstructed provenance and shared telemetry copies past retention, as the inventory says", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      const external = join(f.root, ".terafactory", "provenance", "external");
      const shared = join(f.root, ".terafactory", "telemetry", "shared");
      mkdirSync(external, { recursive: true });
      mkdirSync(shared, { recursive: true });
      const old = new Date(Date.now() - 400 * 86_400_000);
      for (const [dir, name] of [[external, "aaa.json"], [shared, "2025-08-01T00-00-00-000Z.json"]] as const) {
        writeFileSync(join(dir, name), "{}");
        utimesSync(join(dir, name), old, old);
      }
      writeFileSync(join(external, "fresh.json"), "{}");
      const out: string[] = [];
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((s: string) => (out.push(s), true)) as typeof process.stdout.write;
      try {
        assert.equal(await runAuditCommand(["prune", "--apply"], f.root), 0);
      } finally {
        process.stdout.write = write;
      }
      assert.match(out.join(""), /deleted \.terafactory\/provenance\/external\/aaa\.json/);
      assert.equal(existsSync(join(external, "aaa.json")), false);
      assert.equal(existsSync(join(shared, "2025-08-01T00-00-00-000Z.json")), false);
      assert.equal(existsSync(join(external, "fresh.json")), true, "within retention stays");
    } finally {
      f.cleanup();
    }
  });
});
