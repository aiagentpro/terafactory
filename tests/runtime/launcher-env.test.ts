// Started by npx, terafactory drops that npx call's own variables so the
// agent's `npx -y <adapter>` and a check's `npm install` are not redirected
// (found running the own-repository flow with npx --package <tarball>).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";

import { dropLauncherEnv } from "../../cli/src/runtime/launcher-env.ts";

describe("launcher environment", () => {
  it("drops what npx set for its own call and keeps the rest, including the person's npm settings", () => {
    const env: NodeJS.ProcessEnv = {
      npm_command: "exec", npm_config_package: "./terafactory-terafactory-0.1.0.tgz", npm_config_local_prefix: "/work/repo", npm_config_yes: "true",
      npm_package_name: "own-repo", npm_package_json: "/work/repo/package.json", npm_lifecycle_event: "npx",
      npm_config_registry: "https://registry.example.test/", PATH: "/usr/bin", TERA_TRACE_ID: "t-1",
    };
    assert.deepEqual(dropLauncherEnv(env).sort(), ["npm_command", "npm_config_local_prefix", "npm_config_package", "npm_lifecycle_event", "npm_package_json", "npm_package_name"]);
    assert.deepEqual(env, { npm_config_yes: "true", npm_config_registry: "https://registry.example.test/", PATH: "/usr/bin", TERA_TRACE_ID: "t-1" });
  });

  it("leaves everything alone when npx did not start it", () => {
    const env: NodeJS.ProcessEnv = { npm_command: "run-script", npm_config_package: "x", npm_package_name: "y" };
    assert.deepEqual(dropLauncherEnv(env), []);
    assert.equal(env["npm_config_package"], "x");
  });

  it("an agent's npx then runs the adapter it names, not the package npx started terafactory from", () => {
    const env: NodeJS.ProcessEnv = { ...process.env, npm_command: "exec", npm_config_package: "/nonexistent/terafactory.tgz" };
    dropLauncherEnv(env);
    // npm reads npm_config_package as its --package setting; with it gone, a nested npx no longer sees it.
    const r = spawnSync("npm", ["config", "get", "package"], { env, encoding: "utf8", timeout: 30_000 });
    assert.doesNotMatch(r.stdout, /terafactory\.tgz/);
  });
});
