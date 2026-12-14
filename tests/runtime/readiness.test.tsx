// a project's sandbox is asked, once per image and set of programs,
// for each program its checks and holdout runners call; the answer is kept
// for Settings. A fake docker answers as the image would.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { checkReadiness, readReadiness, toolsNeeded } from "../../cli/src/runtime/runner/readiness.ts";
import { SettingsForm } from "../../floor-client/src/components/SettingsPage.tsx";
import type { SettingsView } from "../../cli/src/services/settings.ts";

/** A docker whose image has every program but those in `lacks`; each call is logged. */
function fakeDocker(lacks: readonly string[], fail = false): { path: string; calls: () => string[]; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "tera-fake-docker-ready-"));
  const log = join(dir, "calls.log");
  writeFileSync(join(dir, "docker"), `#!/bin/sh
echo "$*" >> ${log}
${fail ? 'echo "Cannot connect to the Docker daemon" >&2; exit 1' : ""}
script="$(eval echo "\\\${$#}")"
for t in ${lacks.join(" ")}; do case "$script" in *"'$t'"*) echo "missing:$t";; esac; done
exit 0
`);
  chmodSync(join(dir, "docker"), 0o755);
  return { path: join(dir, "docker"), calls: () => { try { return readFileSync(log, "utf8").trim().split("\n"); } catch { return []; } }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("the sandbox's readiness (KT-396)", () => {
  it("reads the programs a project's checks and holdout runners call", () => {
    assert.deepEqual(toolsNeeded(['(cd "dashboard" && pnpm install --frozen-lockfile)\n(cd "dashboard" && pnpm lint)', "poetry install\npoetry run pytest"], ["poetry run pytest {file}", "pnpm exec vitest run {file}"]), ["pnpm", "poetry"]);
  });

  it("names what the image lacks, keeps the answer for the same image and programs, and asks again when either changes", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-ready-"));
    const docker = fakeDocker(["poetry"]);
    try {
      const first = checkReadiness(root, "sha256:aaa", ["pnpm", "poetry"], docker.path);
      assert.deepEqual([first.tools, first.missing, first.failure], [["pnpm", "poetry"], ["poetry"], undefined]);
      assert.match(docker.calls()[0]!, /^run --rm --network none --entrypoint sh sha256:aaa -c /, "no network, no repository");
      checkReadiness(root, "sha256:aaa", ["pnpm", "poetry"], docker.path);
      assert.equal(docker.calls().length, 1, "the same image and programs are not asked again");
      checkReadiness(root, "sha256:bbb", ["pnpm", "poetry"], docker.path);
      assert.equal(docker.calls().length, 2, "a new image is");
      assert.deepEqual(readReadiness(root)?.image, "sha256:bbb");
    } finally {
      docker.cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps Docker not answering as a failure, and asks again next time", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-ready-"));
    const docker = fakeDocker([], true);
    try {
      const r = checkReadiness(root, "sha256:aaa", ["pnpm"], docker.path);
      assert.deepEqual([r.missing, r.failure], [[], "Cannot connect to the Docker daemon"]);
      checkReadiness(root, "sha256:aaa", ["pnpm"], docker.path);
      assert.equal(docker.calls().length, 2);
    } finally {
      docker.cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("says on Settings what the sandbox lacks, or that it has every program", () => {
    const view = { values: { harness: "codex", candidates: [], runner: "local", inspector: { enabled: false }, require_independent_inspection: false, checks: [], required_gates: [], max_attempts: 3, max_concurrent: 1, usd_per_ticket: 10, auto_merge: false, policy_changes: "pull_request", models: {}, packs: {}, security: { sast: "none", secrets: "none", deps: "none", fail_at: "high", allowed_licences: [] }, security_exceptions: [] }, security_options: { sast: ["none"], secrets: ["none"], deps: ["none"], fail_at: ["high"] }, security_accounts: {}, agent_defaults: {}, model_required: false, options: { harness: ["codex"], runner: ["local"], gates: [] }, agents: [], runners: [], inspector_proposal: null, inspector_default: false, inspector_runners: [], inspector_runners_source: "repository", inspector_independence: null, suggested_checks: [], suggested_from: null, base: "main", can_commit: true, concurrency: { recommended_local: 2, max: 16 }, pack_options: [], packs_elsewhere: [], required_packs: [], repository_facts: [], isolation: { level: "none", why: "Sessions run on this machine, under the permission tiers, with no sandbox." } } as unknown as SettingsView;
    const sandbox = { schema_version: 1 as const, image: "sha256:aaa", asked_digest: "x", checked_at: "2026-10-10T02:00:00.000Z", tools: ["pnpm", "poetry"], missing: ["poetry"] };
    assert.match(renderToString(<SettingsForm view={{ ...view, sandbox }} onSaved={() => undefined} catalogs={{}} />), /The sandbox does not have poetry, which the checks or the inspector's tests call/);
    assert.match(renderToString(<SettingsForm view={{ ...view, sandbox: { ...sandbox, missing: [] } }} onSaved={() => undefined} catalogs={{}} />), /The sandbox has every program the checks and the inspector's tests call \(pnpm, poetry\)/);
  });
});
