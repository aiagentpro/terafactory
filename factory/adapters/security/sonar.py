"""One Sonar analysis of a tree, on the client's Sonar server or the platform's (ADR-117 D4).

Usage: sonar.py <target> <raw_out>

Creates a project of its own on the server for this one analysis, runs the
SonarScanner on the tree into it, waits for the server to finish (bounded),
writes the security issues and hotspots it found, and the server's version, to <raw_out> and deletes the
project, so two scans never share one and the server keeps nothing of the
code. Reads SONAR_HOST_URL, SONAR_TOKEN and, for SonarQube Cloud,
SONAR_ORGANIZATION. On failure prints the adapter's result line and exits 3.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
import uuid
from typing import Any

# One HTTP call's limit.
REQUEST_TIMEOUT_S = 30
# How long the server's analysis is waited on once the scanner has sent it; a server queue longer than this fails the scan.
WAIT_S = int(os.environ.get("TERA_SONAR_WAIT_S", "600"))
# Between asks of the server whether the analysis is done.
POLL_INTERVAL_S = float(os.environ.get("TERA_SONAR_POLL_S", "3"))
# The scanner's own limit: reading the tree and sending it.
SCANNER_TIMEOUT_S = 1800
# Issues per page and pages read: Sonar returns at most 10,000 issues to a search.
PAGE_SIZE = 500
MAX_PAGES = 20


class SonarError(Exception):
    def __init__(self, reason: str, detail: str) -> None:
        super().__init__(detail)
        self.reason = reason


def _call(method: str, path: str, params: dict[str, str]) -> Any:
    body = _request(method, path, params)
    return json.loads(body) if body.strip() else {}


def _request(method: str, path: str, params: dict[str, str]) -> str:
    """One call to the server's web API, its body; the token goes to curl on its standard input, never on a command line."""
    url = os.environ["SONAR_HOST_URL"].rstrip("/") + "/" + path + ("?" + urllib.parse.urlencode(params) if params else "")
    config = f'header = "Authorization: Bearer {os.environ["SONAR_TOKEN"]}"\n'
    try:
        r = subprocess.run(["curl", "-sS", "-K", "-", "-X", method, "--max-time", str(REQUEST_TIMEOUT_S), "-w", "\n%{http_code}", url], input=config, capture_output=True, text=True, timeout=REQUEST_TIMEOUT_S + 5, check=False)
    except (OSError, subprocess.TimeoutExpired) as err:
        raise SonarError("run_failed", f"{method} {path}: {err}") from err
    body, _, code = r.stdout.rpartition("\n")
    if r.returncode != 0 or not code.startswith("2"):
        # The server's own words, which say what is wrong (a permission, a key); never the token.
        raise SonarError("run_failed", f"{method} {path} answered {code or r.returncode}: {(body or r.stderr)[:500]}")
    return body


def _org() -> dict[str, str]:
    org = os.environ.get("SONAR_ORGANIZATION", "")
    return {"organization": org} if org else {}


def _bundled_java() -> list[str]:
    """The scanner's own Java, beside it in its install, so no other Java the machine has is used; none when it ships none."""
    scanner = shutil.which("sonar-scanner")
    java = os.path.join(os.path.dirname(os.path.realpath(scanner)), "..", "jre", "bin", "java") if scanner else ""
    return [f"-Dsonar.scanner.javaExePath={os.path.realpath(java)}"] if java and os.access(java, os.X_OK) else []


def _scan(target: str, key: str) -> str:
    """Runs the scanner into project `key` and returns the server's task id."""
    with tempfile.TemporaryDirectory(prefix="tera-sonar-") as work:
        args = ["sonar-scanner", f"-Dsonar.projectKey={key}", "-Dsonar.sources=.", f"-Dsonar.host.url={os.environ['SONAR_HOST_URL']}", f"-Dsonar.working.directory={work}", "-Dsonar.scm.disabled=true", "-Dsonar.qualitygate.wait=false",
                # The Java the image ships, never one the server hands out to run on the worker.
                "-Dsonar.scanner.skipJreProvisioning=true", *_bundled_java()]
        if os.environ.get("SONAR_ORGANIZATION"):
            args.append(f"-Dsonar.organization={os.environ['SONAR_ORGANIZATION']}")
        try:
            # SONAR_TOKEN reaches the scanner through its environment.
            r = subprocess.run(args, cwd=target, capture_output=True, text=True, timeout=SCANNER_TIMEOUT_S, check=False)
        except (OSError, subprocess.TimeoutExpired) as err:
            raise SonarError("run_failed", f"sonar-scanner: {err}") from err
        if r.returncode != 0:
            raise SonarError("run_failed", f"sonar-scanner exited {r.returncode}: {(r.stdout + r.stderr)[-1500:]}")
        try:
            with open(os.path.join(work, "report-task.txt"), encoding="utf-8") as f:
                task = dict(line.strip().split("=", 1) for line in f if "=" in line)
        except OSError as err:
            raise SonarError("run_failed", "sonar-scanner wrote no report-task.txt") from err
        return task["ceTaskId"]


def _wait(task_id: str) -> None:
    deadline = time.monotonic() + WAIT_S
    while True:
        status = str((_call("GET", "api/ce/task", {"id": task_id}).get("task") or {}).get("status", ""))
        if status == "SUCCESS":
            return
        if status in ("FAILED", "CANCELED"):
            raise SonarError("run_failed", f"the server's analysis {task_id} ended {status}")
        if time.monotonic() > deadline:
            raise SonarError("run_failed", f"the server's analysis {task_id} was not done within {WAIT_S} s")
        time.sleep(POLL_INTERVAL_S)


def _server_version() -> str:
    """The server's version, which decides the rules it analysed with; "unknown" when it will not say, which is no reason to fail a finished scan."""
    try:
        return _request("GET", "api/server/version", {}).strip()[:64] or "unknown"
    except SonarError:
        return "unknown"


def _pages(path: str, params: dict[str, str], field: str) -> list[Any]:
    out: list[Any] = []
    for page in range(1, MAX_PAGES + 1):
        data = _call("GET", path, {**params, "ps": str(PAGE_SIZE), "p": str(page)})
        items = data.get(field, []) or []
        out.extend(items)
        total = int((data.get("paging") or {}).get("total", data.get("total", 0)) or 0)
        if len(items) < PAGE_SIZE or len(out) >= total:
            break
    return out


def main(argv: list[str]) -> int:
    target, raw = argv[1], argv[2]
    # A project of this scan's own: never the client's real one, and never another scan's.
    key = f"tera-scan-{uuid.uuid4().hex}"
    created = False
    try:
        _call("POST", "api/projects/create", {"project": key, "name": key, **_org()})
        created = True
        _wait(_scan(target, key))
        issues = _pages("api/issues/search", {"componentKeys": key, "resolved": "false"}, "issues")
        hotspots = _pages("api/hotspots/search", {"project": key}, "hotspots")
        with open(raw, "w", encoding="utf-8") as f:
            json.dump({"key": key, "server_version": _server_version(), "issues": issues, "hotspots": hotspots}, f)
        return 0
    except SonarError as err:
        print(json.dumps({"ok": False, "reason": err.reason, "tool": "sonar", "detail": str(err)[:2000]}))
        return 3
    finally:
        if created:
            _delete(key)


def _delete(key: str) -> None:
    try:
        _call("POST", "api/projects/delete", {"project": key})
    except SonarError as err:
        # A project left behind holds nothing the scan relies on; it is said, for the server's owner to remove.
        print(json.dumps({"event": "security.sonar.delete_failed", "project": key, "detail": str(err)[:500]}), file=sys.stderr)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
