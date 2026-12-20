"""One trusted checkout, one release branch, one production service.

The caller serializes execution and journals each attempt. After an interrupted
attempt it calls reconcile(), which cannot take a hold, push, or redeploy.
"""
from __future__ import annotations

import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
REPO = "montymi/symphony"
PROJECT = "474cbe66-f247-4d34-a446-9f7c66439a46"
SERVICE = "1fd1e857-0feb-4f7c-91f3-7da02eed4fe6"
ENVIRONMENT = "production"
SCOPE = ("--project", PROJECT, "--service", SERVICE, "--environment", ENVIRONMENT)
SHA = re.compile(r"[0-9a-f]{40}")
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
ORIGINS = {prefix + REPO + suffix
           for prefix in ("https://github.com/", "git@github.com:", "ssh://git@github.com/")
           for suffix in ("", ".git")}
READ_ERRORS = (OSError, subprocess.SubprocessError, ValueError, RecursionError)


def _result(state: str, code: str, deployment_id: str | None = None) -> dict:
    return {"state": state, "code": code, "deployment_id": deployment_id}


def _run(*args: str, timeout: int = 90) -> subprocess.CompletedProcess:
    # Never inherit an ambient checkout selection. Only the operator supplies
    # the environment, CLI installations and credentials.
    env = {k: v for k, v in os.environ.items() if k not in
           {"GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"}}
    env.update(GH_HOST="github.com", GH_PROMPT_DISABLED="1", GIT_TERMINAL_PROMPT="0")
    return subprocess.run(args, cwd=ROOT, env=env, shell=False, stdin=subprocess.DEVNULL,
                          capture_output=True, timeout=timeout, check=True)


def _origin_ok() -> bool:
    # get-url expands Git URL rewrites. Reject extra push URLs, even if one is correct.
    for direction in ((), ("--push",)):
        urls = _run("git", "remote", "get-url", *direction, "--all", "origin").stdout.decode().splitlines()
        if len(urls) != 1 or urls[0] not in ORIGINS:
            return False
    return True


def _refs() -> tuple[str, str]:
    main, release = "refs/heads/main", "refs/heads/release"
    lines = _run("git", "ls-remote", "--refs", "origin", main, release).stdout.decode().splitlines()
    refs = {}
    for line in lines:
        sha, ref = line.split()
        if ref in refs or not SHA.fullmatch(sha):
            raise ValueError("invalid remote ref")
        refs[ref] = sha
    if set(refs) != {main, release}:
        raise ValueError("incomplete remote refs")
    return refs[main], refs[release]


def _healthy() -> bool:
    # This is a bootstrap liveness signal only. The Railway record binds the SHA.
    conn = http.client.HTTPSConnection("symphony.montymi.com", timeout=10)
    try:
        conn.request("GET", "/healthz", headers={"Cache-Control": "no-cache"})
        response = conn.getresponse()
        if response.status != 200 or response.headers.get_content_type() != "application/json":
            return False
        raw = response.read(4097)
        if len(raw) > 4096:
            return False
        data = json.loads(raw)
        return (isinstance(data, dict) and data.get("status") == "ok"
                and data.get("mode") == "bootstrap" and data.get("dispatch") is False)
    finally:
        conn.close()


def _verify_live(sha: str) -> dict:
    items = json.loads(_run("railway", "deployment", "list", *SCOPE, "--limit", "1", "--json").stdout)
    if not isinstance(items, list) or len(items) != 1 or not isinstance(items[0], dict):
        return _result("unconfirmed", "rollout_unconfirmed")
    item = items[0]
    meta, deployment = item.get("meta"), item.get("id")
    if (not isinstance(meta, dict) or meta.get("repo") != REPO or meta.get("branch") != "release"
            or meta.get("commitHash") != sha or not isinstance(deployment, str) or not UUID.fullmatch(deployment)):
        return _result("unconfirmed", "rollout_unconfirmed")
    if item.get("status") != "SUCCESS":
        return _result("unconfirmed", "rollout_unconfirmed", deployment)
    try:
        healthy = _healthy()
    except (OSError, http.client.HTTPException, ValueError, RecursionError):
        healthy = False
    if not healthy:
        return _result("unconfirmed", "health_unconfirmed", deployment)
    # Recheck after the HTTP request in case another operator moved the branch.
    if _refs()[1] != sha:
        return _result("unconfirmed", "release_unconfirmed")
    return _result("succeeded", "verified", deployment)


def _operate(sha: str, *, promote: bool) -> dict:
    # A failed read during reconciliation cannot establish that no push happened.
    failure = "blocked" if promote else "unconfirmed"
    if type(sha) is not str or not SHA.fullmatch(sha):
        return _result(failure, "invalid_sha")
    try:
        if not _origin_ok():
            return _result(failure, "wrong_origin")
        main, current = _refs()
        if current == sha:
            failure = "unconfirmed"
            return _verify_live(sha)
        if not promote:
            return _result("unconfirmed", "release_unconfirmed")
        if main != sha:
            return _result("blocked", "stale_sha")

        # Invoke the existing guard from this trusted tree. No code is loaded
        # from the requested revision. Do not retry an ambiguous push.
        failure = "unconfirmed"
        try:
            _run(sys.executable, "-I", "-B", str(ROOT / "scripts" / "release.py"),
                 "--sha", sha, "--wait", "1200", *SCOPE, timeout=2700)
        except subprocess.CalledProcessError as exc:
            # Only code 3 guarantees the guard stopped before promotion.
            if exc.returncode == 3:
                return _result("blocked", "gate_refused")
            return _result("unconfirmed", "release_unconfirmed")
        if _refs()[1] != sha:
            return _result("unconfirmed", "release_unconfirmed")
        return _verify_live(sha)
    except READ_ERRORS:
        return _result(failure, "provider_unavailable")


def execute(sha: str) -> dict:
    """Attempt one pinned promotion, or verify an already-promoted commit."""
    return _operate(sha, promote=True)


def reconcile(sha: str) -> dict:
    """Read GitHub, Railway and the public health check without mutating state."""
    return _operate(sha, promote=False)
