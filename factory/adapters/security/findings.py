"""The one findings report every security adapter writes (ADR-117 D3).

Usage: findings.py <root> <report_path> <tool>=<raw_report> ... [--not-run <tool>=<reason> ...] [--version <tool>=<version> ...] [--db <json>]

Reads each scanner's own report, writes the shared report to <report_path>
and prints the adapter's result line. A finding's fingerprint is its tool,
rule, file and the text it matched, never its line, so it survives the lines
above it moving; a secret's value is never written, only a hash of it.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from typing import Any, Callable, Optional

SCHEMA_VERSION = 1
# Bandit's hard-coded password checks, whose message quotes the password.
BANDIT_SECRETS = frozenset({"B105", "B106", "B107"})
SEVERITIES = ("critical", "high", "medium", "low")
# Lines of a file read to fingerprint a finding; a finding past them is fingerprinted by its rule and file alone.
MAX_LINES_READ = 200_000
# eslint-plugin-security warns on every rule alike; these say how much each one matters.
ESLINT_SEVERITY = {
    "security/detect-eval-with-expression": "high",
    "security/detect-child-process": "high",
    "security/detect-non-literal-require": "high",
    "security/detect-new-buffer": "medium",
    "security/detect-pseudoRandomBytes": "medium",
    "security/detect-unsafe-regex": "medium",
    "security/detect-no-csrf-before-method-override": "medium",
    "security/detect-buffer-noassert": "medium",
    "security/detect-disable-mustache-escape": "high",
    "security/detect-possible-timing-attacks": "low",
    "security/detect-object-injection": "low",
    "security/detect-non-literal-fs-filename": "low",
    "security/detect-non-literal-regexp": "low",
    "security/detect-bidi-characters": "high",
}

Finding = dict[str, Any]

# A long token a scanner's message may quote back (Bandit's "hardcoded password: '...'"); masked only when shaped like a key.
LONG_TOKEN = re.compile(r"(?<![A-Za-z0-9/+=_-])[A-Za-z0-9/+=_-]{16,}(?![A-Za-z0-9/+=_-])")
# Keys mix letters and digits; words, identifiers and paths (PreparedStatement, internationalized) do not, and advisory ids are public.
KEY_SHAPED = re.compile(r"(?=.*[0-9])(?=.*[A-Za-z])")
ADVISORY_ID = re.compile(r"(CVE|GHSA|PYSEC|GO|RUSTSEC|OSV|SNYK|GMS|DSA|DLA|RHSA|USN|ALAS)-[A-Za-z0-9-]+", re.IGNORECASE)
# A lower-case path such as net/http/internal/http2, as advisories name packages; a key with slashes mixes cases.
PACKAGE_PATH = re.compile(r"[a-z0-9._-]+(/[a-z0-9._-]+)+")
QUOTED = re.compile(r"(['\"])(?:(?!\1).){6,}\1")


def _mask_key(m: re.Match[str]) -> str:
    token = m.group(0)
    public = ADVISORY_ID.fullmatch(token) or PACKAGE_PATH.fullmatch(token)
    return "***" if KEY_SHAPED.match(token) and not public else token


def _redact(message: str, secret: bool) -> str:
    """A message without the values it quotes: every quoted value when the finding is a secret, else key-shaped tokens."""
    text = QUOTED.sub(r"\1***\1", message) if secret else message
    return LONG_TOKEN.sub(_mask_key, text)


def _rel(root: str, path: str) -> str:
    absolute = path if os.path.isabs(path) else os.path.join(root, path)
    rel = os.path.relpath(os.path.realpath(absolute), os.path.realpath(root))
    return rel.replace(os.sep, "/")


def _line_text(root: str, rel: str, line: Optional[int]) -> str:
    if not line:
        return ""
    try:
        with open(os.path.join(root, rel), encoding="utf-8", errors="replace") as f:
            for n, text in enumerate(f, start=1):
                if n == line:
                    return " ".join(text.split())
                if n > MAX_LINES_READ:
                    break
    except OSError:
        return ""
    return ""


def _fingerprint(*parts: str) -> str:
    return hashlib.sha256("\x1f".join(parts).encode("utf-8")).hexdigest()[:32]


def _finding(root: str, tool: str, rule: str, severity: str, path: str, line: Optional[int], message: str, **extra: Any) -> Finding:
    rel = _rel(root, path)
    anchor = extra.pop("anchor", None)
    text = anchor if anchor is not None else _line_text(root, rel, line)
    sev = severity if severity in SEVERITIES else "low"
    secret = bool(extra.pop("secret", False))
    # match: the same finding wherever its file is, so a renamed file's findings are matched to the base's.
    return {"tool": tool, "rule": rule, "severity": sev, "file": rel, "line": line, "message": _redact(message.strip(), secret), "fingerprint": _fingerprint(tool, rule, rel, text), "match": _fingerprint(tool, rule, text), **{k: v for k, v in extra.items() if v not in (None, "")}}


def _bandit(root: str, data: Any) -> list[Finding]:
    return [_finding(root, "bandit", f"{r.get('test_id')}:{r.get('test_name')}", str(r.get("issue_severity", "")).lower(), r.get("filename", "?"), r.get("line_number"), r.get("issue_text", ""), secret=str(r.get("test_id", "")) in BANDIT_SECRETS, cwe=f"CWE-{(r.get('issue_cwe') or {}).get('id')}" if (r.get("issue_cwe") or {}).get("id") else None) for r in data.get("results", [])]


def _eslint(root: str, data: Any) -> list[Finding]:
    out: list[Finding] = []
    for f in data:
        for m in f.get("messages", []):
            rule = m.get("ruleId")
            if rule is None:
                # A file ESLint could not parse is not a finding; the adapter reports it as not scanned.
                continue
            out.append(_finding(root, "eslint-plugin-security", rule, ESLINT_SEVERITY.get(rule, "medium"), f.get("filePath", "?"), m.get("line"), m.get("message", "")))
    return out


def _grep(tool: str, root: str, data: Any) -> list[Finding]:
    by_level = {"ERROR": "high", "WARNING": "medium", "INFO": "low"}
    out: list[Finding] = []
    for r in data.get("results", []):
        extra = r.get("extra", {})
        meta = extra.get("metadata", {}) or {}
        sev = meta.get("tera_severity") or by_level.get(str(extra.get("severity", "")).upper(), "low")
        rule = str(r.get("check_id", "?")).split(".")[-1]
        cwe = meta.get("cwe")
        out.append(_finding(root, tool, rule, sev, r.get("path", "?"), (r.get("start") or {}).get("line"), extra.get("message", ""), cwe=cwe if isinstance(cwe, str) else None))
    return out


def _gitleaks(root: str, data: Any) -> list[Finding]:
    # The secret itself is only hashed into the fingerprint: neither it nor the line holding it is written.
    return [_finding(root, "gitleaks", r.get("RuleID", "secret"), "high", r.get("File", "?"), r.get("StartLine"), r.get("Description", "a secret"), secret=True, anchor=hashlib.sha256(str(r.get("Secret", "")).encode("utf-8")).hexdigest()) for r in data or []]


def _trivy_vulns(root: str, data: Any) -> list[Finding]:
    out: list[Finding] = []
    for result in data.get("Results", []) or []:
        target = result.get("Target", "?")
        for v in result.get("Vulnerabilities", []) or []:
            pkg, version, advisory = v.get("PkgName", "?"), v.get("InstalledVersion", ""), v.get("VulnerabilityID", "")
            out.append(_finding(root, "trivy", advisory or "vulnerability", str(v.get("Severity", "")).lower(), target, None, v.get("Title") or advisory, anchor=f"{pkg}@{version}", package=pkg, version=version, advisory=advisory, fixed_version=v.get("FixedVersion"), url=v.get("PrimaryURL")))
    return out


def _trivy_secrets(root: str, data: Any) -> list[Finding]:
    out: list[Finding] = []
    for result in data.get("Results", []) or []:
        for s in result.get("Secrets", []) or []:
            out.append(_finding(root, "trivy", s.get("RuleID", "secret"), str(s.get("Severity", "")).lower(), result.get("Target", "?"), s.get("StartLine"), s.get("Title", "a secret"), secret=True, anchor=hashlib.sha256(str(s.get("Match", "")).encode("utf-8")).hexdigest()))
    return out


# How much a package's licence matters: one the project does not allow fails at the default bar; one that could not be read or checked is recorded.
LICENCE_SEVERITY = {"not_allowed": "high", "unknown": "medium", "unchecked": "medium"}


def _licences(root: str, data: Any) -> list[Finding]:
    out: list[Finding] = []
    for e in data or []:
        status = e.get("status")
        if status not in LICENCE_SEVERITY:
            continue
        pkg, version = e.get("package", "?"), e.get("version", "")
        named = ", ".join(e.get("licences") or []) or "no licence it states"
        message = {"not_allowed": f"{pkg} {version} is under {named}, which this project does not allow", "unknown": f"{pkg} {version}'s licence cannot be read ({named})", "unchecked": f"{pkg} {version}'s licence was not checked: {e.get('why', '')}"}[status]
        indirect = " (an indirect dependency)" if e.get("relationship") == "indirect" else ""
        out.append(_finding(root, "licences", f"licence-{status.replace('_', '-')}", LICENCE_SEVERITY[status], e.get("target", "?"), None, message + indirect, anchor=f"{pkg}@{version}", package=pkg, version=version, licence=named if e.get("licences") else None))
    return out


# Snyk Code's SARIF level for each of its own severities.
SARIF_SEVERITY = {"error": "high", "warning": "medium", "note": "low"}


def _snyk_deps(root: str, data: Any) -> list[Finding]:
    out: list[Finding] = []
    seen: set[tuple[str, str, str, str]] = set()
    # One project's report is an object; --all-projects writes a list of them.
    for project in data if isinstance(data, list) else [data] if data else []:
        target = project.get("displayTargetFile") or project.get("targetFile") or project.get("path") or "?"
        for v in project.get("vulnerabilities", []) or []:
            pkg, version, advisory = v.get("packageName") or v.get("name", "?"), str(v.get("version", "")), v.get("id", "")
            # Snyk lists a vulnerability once per path that pulls the package in; it is one finding.
            key = (advisory, pkg, version, target)
            if key in seen:
                continue
            seen.add(key)
            via = " (an indirect dependency)" if len(v.get("from") or []) > 2 else ""
            fixed = ", ".join(v.get("fixedIn") or []) or None
            if v.get("type") == "license":
                out.append(_finding(root, "snyk", f"licence:{v.get('license', '?')}", str(v.get("severity", "")).lower(), target, None, f"{pkg} {version} is under {v.get('license', 'a licence')}, which the Snyk organization's licence policy flags" + via, anchor=f"{pkg}@{version}", package=pkg, version=version, licence=v.get("license")))
                continue
            cve = ((v.get("identifiers") or {}).get("CVE") or [None])[0]
            out.append(_finding(root, "snyk", advisory or "vulnerability", str(v.get("severity", "")).lower(), target, None, (v.get("title") or advisory) + via, anchor=f"{pkg}@{version}", package=pkg, version=version, advisory=cve or advisory, fixed_version=fixed, url=f"https://security.snyk.io/vuln/{advisory}" if advisory else None))
    return out


def _snyk_code(root: str, data: Any) -> list[Finding]:
    out: list[Finding] = []
    for run in data.get("runs", []) or []:
        rules = {r.get("id"): r for r in ((run.get("tool") or {}).get("driver") or {}).get("rules", []) or []}
        for r in run.get("results", []) or []:
            loc = ((r.get("locations") or [{}])[0].get("physicalLocation") or {})
            rule = str(r.get("ruleId", "?"))
            cwe = (((rules.get(rule) or {}).get("properties") or {}).get("cwe") or [None])[0]
            # A result Snyk reports as suppressed still counts: the change's own ignores never hide a finding.
            out.append(_finding(root, "snyk-code", rule, SARIF_SEVERITY.get(str(r.get("level", "")), "low"), (loc.get("artifactLocation") or {}).get("uri", "?"), (loc.get("region") or {}).get("startLine"), (r.get("message") or {}).get("text", ""), cwe=cwe if isinstance(cwe, str) else None))
    return out


def _suppressions(tool: str, rule: str, words: str) -> Callable[[str, str], list[Finding]]:
    """A scanner's in-code suppression comments, from `grep -rn`, each a finding of its own: one the change adds fails like what it hides."""
    def read(root: str, text: str) -> list[Finding]:
        out: list[Finding] = []
        for row in text.splitlines():
            path, _, rest = row.partition(":")
            line, _, code = rest.partition(":")
            if line.isdigit():
                out.append(_finding(root, tool, rule, "high", path, int(line), f"{words} hides {tool} findings here; fix what it hides instead", anchor=" ".join(code.split())))
        return out
    return read


# Sonar's severity of an issue's impact (SonarQube 10+), and of its older single severity.
SONAR_IMPACT = {"BLOCKER": "critical", "HIGH": "high", "MEDIUM": "medium", "LOW": "low", "INFO": "low"}
SONAR_LEGACY = {"BLOCKER": "critical", "CRITICAL": "high", "MAJOR": "medium", "MINOR": "low", "INFO": "low"}
# A security hotspot is code a person should review, not a vulnerability: it is recorded below the default bar.
SONAR_HOTSPOT = {"HIGH": "medium", "MEDIUM": "low", "LOW": "low"}


def _sonar(root: str, data: Any) -> list[Finding]:
    def path(component: str) -> str:
        # A component is "<project key>:<path>".
        return component.partition(":")[2] or component

    out: list[Finding] = []
    for i in data.get("issues", []) or []:
        impacts = [x for x in i.get("impacts", []) or [] if x.get("softwareQuality") == "SECURITY"]
        if not impacts and i.get("type") != "VULNERABILITY":
            continue
        sev = SONAR_IMPACT.get(str(impacts[0].get("severity", "")), "low") if impacts else SONAR_LEGACY.get(str(i.get("severity", "")), "low")
        out.append(_finding(root, "sonar", str(i.get("rule", "?")), sev, path(str(i.get("component", "?"))), i.get("line"), i.get("message", "")))
    for h in data.get("hotspots", []) or []:
        out.append(_finding(root, "sonar", f"hotspot:{h.get('ruleKey', '?')}", SONAR_HOTSPOT.get(str(h.get("vulnerabilityProbability", "")), "low"), path(str(h.get("component", "?"))), h.get("line"), f"security hotspot to review: {h.get('message', '')}"))
    return out


def _snyk_untested(data: Any) -> list[dict[str, str]]:
    """The projects snyk could not test (a manifest it could not resolve), each recorded as not run."""
    projects = data if isinstance(data, list) else [data] if data else []
    return [{"tool": "snyk", "reason": f"{p.get('path') or p.get('targetFile') or '?'}: {str(p.get('error', ''))[:300]}"} for p in projects if p.get("ok") is False and p.get("error")]


# Readers given the scanner's output as text rather than JSON.
TEXT_READERS: dict[str, Callable[[str, str], list[Finding]]] = {
    "snyk-ignores": _suppressions("snyk-code", "deepcode-ignore", "a `deepcode ignore` comment"),
    "sonar-ignores": _suppressions("sonar", "nosonar", "a `NOSONAR` comment"),
}

READERS: dict[str, Callable[[str, Any], list[Finding]]] = {
    "snyk-deps": _snyk_deps,
    "snyk-code": _snyk_code,
    "sonar": _sonar,
    "licences": _licences,
    "bandit": _bandit,
    "eslint-plugin-security": _eslint,
    "opengrep": lambda root, data: _grep("opengrep", root, data),
    "semgrep": lambda root, data: _grep("semgrep", root, data),
    "gitleaks": _gitleaks,
    "trivy-vuln": _trivy_vulns,
    "trivy-secret": _trivy_secrets,
}


def main(argv: list[str]) -> int:
    root, report_path, rest = argv[1], argv[2], argv[3:]
    sources: list[tuple[str, str]] = []
    not_run: list[dict[str, str]] = []
    db: Optional[dict[str, Any]] = None
    versions: dict[str, str] = {}
    i = 0
    while i < len(rest):
        if rest[i] == "--db":
            # The vulnerability database the scan read: when it was made, so a stale one is never a pass.
            db = json.loads(rest[i + 1])
            i += 2
            continue
        if rest[i] == "--version":
            # Each scanner's version as it reported it, so a record names what judged the change.
            tool, _, version = rest[i + 1].partition("=")
            versions[tool] = version or "unknown"
            i += 2
            continue
        if rest[i] == "--not-run":
            tool, _, reason = rest[i + 1].partition("=")
            not_run.append({"tool": tool, "reason": reason})
            i += 2
            continue
        tool, _, raw = rest[i].partition("=")
        sources.append((tool, raw))
        i += 1
    findings: list[Finding] = []
    unreadable: list[str] = []
    for tool, raw in sources:
        try:
            with open(raw, encoding="utf-8") as f:
                text = f.read()
            data = json.loads(text) if text.strip() and tool not in TEXT_READERS else []
            findings.extend(TEXT_READERS[tool](root, text) if tool in TEXT_READERS else READERS[tool](root, data))
            if tool == "snyk-deps":
                not_run.extend(_snyk_untested(data))
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            unreadable.append(tool)
    tools = sorted({t.split("-")[0] if t.startswith(("trivy", "snyk", "sonar")) else t for t, _ in sources})
    if unreadable:
        # A report that cannot be read is no evidence of no findings.
        print(json.dumps({"ok": False, "reason": "report_unparseable", "tool": ",".join(tools), "detail": f"could not read the report of {', '.join(unreadable)}"}))
        return 0
    findings.sort(key=lambda f: (SEVERITIES.index(f["severity"]), f["file"], f["line"] or 0, f["rule"]))
    counts = {s: sum(1 for f in findings if f["severity"] == s) for s in SEVERITIES}
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump({"schema_version": SCHEMA_VERSION, "tools": tools, "not_run": not_run, **({"versions": versions} if versions else {}), **({"db": db} if db else {}), "findings": findings}, f, indent=1)
    print(json.dumps({"ok": True, "tool": ",".join(tools), "findings_count": len(findings), "severity_counts": counts, "output_path": report_path, **({"versions": versions} if versions else {}), **({"not_run": not_run} if not_run else {}), **({"db": db} if db else {})}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
