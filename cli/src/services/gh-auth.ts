// Whether GitHub can be reached as this person without a token in .env
//: GH_TOKEN, or the gh CLI signed in. The GitHub adapters accept
// either (factory/adapters/git/github.sh), so neither setup nor Connections
// asks for a token gh already has.

import { spawnSync } from "node:child_process";

// `gh auth status` answers from its local config at once; a hung CLI is not signed in.
const GH_TIMEOUT_MS = 15_000;

export function githubSignedIn(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env["GH_TOKEN"]) || spawnSync("gh", ["auth", "status"], { encoding: "utf8", timeout: GH_TIMEOUT_MS, env }).status === 0;
}
