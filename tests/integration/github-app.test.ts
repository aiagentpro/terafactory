// AC5 against GitHub: a real GitHub App installed on a test
// repository mints an installation token through the git adapter, and the
// GitHub adapter lists the repository's pull requests on it with no
// person's sign-in in the environment. Gated by TERA_INTEGRATION=1 and:
//   TERA_IT_GITHUB_APP_ID, TERA_IT_GITHUB_APP_INSTALLATION_ID,
//   TERA_IT_GITHUB_APP_PRIVATE_KEY_PATH, TERA_IT_GITHUB_REPO (owner/repo)

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callAdapter, githubAppToken } from "../../cli/src/adapters/loader.ts";

const NEEDED = ["TERA_IT_GITHUB_APP_ID", "TERA_IT_GITHUB_APP_INSTALLATION_ID", "TERA_IT_GITHUB_APP_PRIVATE_KEY_PATH", "TERA_IT_GITHUB_REPO"] as const;
const missing = NEEDED.filter((v) => !process.env[v]);
const skip = process.env["TERA_INTEGRATION"] !== "1" ? "set TERA_INTEGRATION=1" : missing.length > 0 ? `set ${missing.join(", ")}` : false;

describe("GitHub App identity against GitHub (KT-312)", { skip }, () => {
  it("mints an installation token and lists pull requests on it, with no person's sign-in", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-it-app-"));
    try {
      const env: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"], HOME: root, GH_REPO: process.env["TERA_IT_GITHUB_REPO"],
        GITHUB_APP_ID: process.env["TERA_IT_GITHUB_APP_ID"], GITHUB_APP_INSTALLATION_ID: process.env["TERA_IT_GITHUB_APP_INSTALLATION_ID"],
        GITHUB_APP_PRIVATE_KEY_PATH: process.env["TERA_IT_GITHUB_APP_PRIVATE_KEY_PATH"],
      };
      const t = await githubAppToken({ repoRoot: root, category: "git", impl: "github", fn: "it" }, env);
      assert.match(t.token, /^ghs_/);
      assert.ok(Date.parse(t.expires_at) > Date.now());
      assert.ok(t.app, "GitHub names the App");
      const listed = await callAdapter({ category: "git", impl: "github", fn: "tera_git_pr_list", args: ["state=open"], repoRoot: root, env });
      assert.equal(listed.ok, true, listed.stdout + listed.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
