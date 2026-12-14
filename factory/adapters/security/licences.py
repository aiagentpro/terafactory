"""Each package's licence, for a project that allows only some (ADR-117).

Usage: licences.py <trivy_report> <allowed_spdx_csv> <cache_dir> <out>

Reads the packages Trivy listed (--list-all-pkgs), looks each one's licences
up on deps.dev (Google's open package metadata: npm, PyPI, Go, Maven, Cargo,
NuGet), kept per package version in <cache_dir>, and writes one entry per
package: allowed, not_allowed, unknown (no licence it could read), or
unchecked (an ecosystem deps.dev does not hold, or a lookup that failed).
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import urllib.parse
from typing import Any, Optional

# deps.dev's system for each of Trivy's package types.
SYSTEMS = {
    "npm": "npm", "yarn": "npm", "pnpm": "npm", "bun": "npm", "node-pkg": "npm",
    "pip": "pypi", "pipenv": "pypi", "poetry": "pypi", "uv": "pypi", "python-pkg": "pypi",
    "gomod": "go", "gobinary": "go",
    "pom": "maven", "gradle": "maven", "sbt": "maven", "jar": "maven",
    "cargo": "cargo", "rust-binary": "cargo",
    "nuget": "nuget", "dotnet-core": "nuget", "packages-props": "nuget",
}
API = "https://api.deps.dev/v3/systems/{system}/packages/{name}/versions/{version}"
# One lookup's limit; a scan of a thousand packages is cached after its first run.
LOOKUP_TIMEOUT_S = 10
# Lookups one scan makes beyond the cache; past them its packages are unchecked, never passed.
MAX_LOOKUPS = 400
# What deps.dev says when it has a licence it cannot name.
UNREADABLE = {"non-standard", "unknown", ""}


def permitted(expression: str, allowed: set[str]) -> bool:
    """Whether an SPDX licence expression is allowed: AND binds tighter than OR, parentheses group, an id WITH an exception is its id."""
    tokens = expression.replace("(", " ( ").replace(")", " ) ").split()
    at = 0

    def peek() -> str:
        return tokens[at] if at < len(tokens) else ""

    def take() -> str:
        nonlocal at
        at += 1
        return tokens[at - 1]

    def factor() -> bool:
        if peek() == "(":
            take()
            v = either()
            if peek() == ")":
                take()
            return v
        licence = take() if peek() else ""
        if peek() == "WITH":
            take()
            take()
        return licence in allowed

    def both() -> bool:
        v = factor()
        while peek() == "AND":
            take()
            v = factor() and v
        return v

    def either() -> bool:
        v = both()
        while peek() == "OR":
            take()
            v = both() or v
        return v

    return either() if tokens else False


def lookup(system: str, name: str, version: str, cache_dir: str) -> Optional[list[str]]:
    """The package version's licences, from the cache or deps.dev; None when they could not be read."""
    key = os.path.join(cache_dir, system, urllib.parse.quote(f"{name}@{version}", safe="") + ".json")
    if os.path.exists(key):
        with open(key, encoding="utf-8") as f:
            cached: list[str] = json.load(f)
            return cached
    url = API.format(system=system, name=urllib.parse.quote(name, safe=""), version=urllib.parse.quote(version, safe=""))
    try:
        r = subprocess.run(["curl", "-fsS", "--max-time", str(LOOKUP_TIMEOUT_S), url], capture_output=True, text=True, timeout=LOOKUP_TIMEOUT_S + 5, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if r.returncode != 0:
        return None
    try:
        found = [str(x) for x in (json.loads(r.stdout).get("licenses") or [])]
    except ValueError:
        return None
    os.makedirs(os.path.dirname(key), exist_ok=True)
    with open(key, "w", encoding="utf-8") as f:
        json.dump(found, f)
    return found


def main(argv: list[str]) -> int:
    report, allowed_csv, cache_dir, out = argv[1], argv[2], argv[3], argv[4]
    allowed = {a.strip() for a in allowed_csv.split(",") if a.strip()}
    with open(report, encoding="utf-8") as f:
        data: Any = json.load(f)
    entries: list[dict[str, Any]] = []
    lookups = 0
    for result in data.get("Results", []) or []:
        system = SYSTEMS.get(str(result.get("Type", "")))
        for p in result.get("Packages", []) or []:
            name, version = str(p.get("Name", "")), str(p.get("Version") or "")
            if not version or p.get("Relationship") == "root":
                continue
            base = {"package": name, "version": version, "target": result.get("Target", "?"), "relationship": p.get("Relationship")}
            if system is None:
                entries.append({**base, "status": "unchecked", "why": f"no licence source for {result.get('Type')} packages"})
                continue
            cached = os.path.exists(os.path.join(cache_dir, system, urllib.parse.quote(f"{name}@{version}", safe="") + ".json"))
            if not cached and lookups >= MAX_LOOKUPS:
                entries.append({**base, "status": "unchecked", "why": f"more than {MAX_LOOKUPS} packages to look up in one scan"})
                continue
            lookups += 0 if cached else 1
            licences = lookup(system, name, version, cache_dir)
            if licences is None:
                entries.append({**base, "status": "unchecked", "why": "its licence could not be looked up"})
            elif not [x for x in licences if x.lower() not in UNREADABLE]:
                entries.append({**base, "status": "unknown", "licences": licences})
            else:
                named = [x for x in licences if x.lower() not in UNREADABLE]
                entries.append({**base, "status": "allowed" if all(permitted(x, allowed) for x in named) else "not_allowed", "licences": named})
    with open(out, "w", encoding="utf-8") as f:
        json.dump(entries, f)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
