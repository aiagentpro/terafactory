#!/usr/bin/env bash
# Lets the release workflow publish this package to npm with no stored token
# (npm trusted publishing over OIDC). Run once, by a maintainer of the
# package, after its first version is on npm. It asks you to sign in on the web.
#
#   bash scripts/npm-trust.sh [--dry-run]
set -euo pipefail

cd "$(dirname "$0")/.."
package="$(node -p 'require("./package.json").name')"
repo="$(node -p 'require("./package.json").repository.url.replace(/^.*github\.com[\/:]|\.git$/g, "")')"
# `npm trust` arrived in npm 11.10; Node 20 and 22 ship an older npm.
npm_cli=(npx -y "npm@^11.18.0")

if ! "${npm_cli[@]}" view "$package" version >/dev/null 2>&1; then
  echo "$package is not on npm yet. Publish the first version by hand, then run this again." >&2
  exit 1
fi
"${npm_cli[@]}" whoami >/dev/null 2>&1 || "${npm_cli[@]}" login --auth-type=web
"${npm_cli[@]}" trust github "$package" --file release.yml --repo "$repo" --allow-publish "$@"
