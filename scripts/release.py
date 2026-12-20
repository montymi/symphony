#!/usr/bin/env python3
"""Release Symphony's runner: the gate between a merge and a deploy.

Railway deploys the Symphony service from the branch ``release``, never from ``main``, because a
restart ends the run in flight (its claim then waits out the 30-minute lease). This script
fast-forwards ``release`` to ``origin/main`` only when:

1. ``release`` is behind ``main`` (nothing on ``release`` that ``main`` lacks);
2. every check GitHub ran on that commit passed (skipped is fine; none at all is not), except the
   standalone CLI builds (``nightly / ...``), which Railway never deploys;
3. no run is open and the dispatch lock is free, read from the run store in production.

Hold dispatch on the outgoing controller, push, and verify the exact deployment. ``--force-busy`` is the explicit way past (3),
for when the run in flight is already lost.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time

REPO = "montymi/symphony"
PASSED = {"success", "skipped", "neutral"}
# Checks that build artifacts Railway never deploys (the standalone CLI binaries, from burrito-nightly) do not gate a
# release of the service. Every other check still must have run, finished and passed.
NOT_DEPLOYED = ("nightly / ",)
HOLD_SCRIPT = "deploy/worker/hold-release.mjs"
# One-time migration for a running revision that predates the drain helper.
BUSY_QUERY = (
    "const {DatabaseSync}=require('node:sqlite');"
    "const d=new DatabaseSync('/identity/symphony-runs/runs.sqlite',{readOnly:true});"
    "d.exec('BEGIN');"
    "const open=d.prepare(\"select name,ticket_id,revision,state from runs where state!='stopped'\").all();"
    "const lock=d.prepare('select ticket_id,revision from dispatch_lock').all();"
    "console.log(JSON.stringify({open,lock}))"
)


class ReleaseError(Exception):
    pass


def sh(cmd: list[str]) -> str:
    r = subprocess.run(cmd, capture_output=True, text=True, check=False, timeout=90, stdin=subprocess.DEVNULL)
    if r.returncode != 0:
        raise ReleaseError(f"{' '.join(cmd[:3])} failed: {(r.stderr or r.stdout).strip()[-300:]}")
    return r.stdout


def gating(runs: list[dict]) -> list[dict]:
    """The checks a release of the service depends on."""
    return [r for r in runs if not str(r.get("name", "")).startswith(NOT_DEPLOYED)]


def checks_problem(runs: list[dict]) -> str | None:
    """Why the commit's checks do not let it out, or None."""
    if not runs:
        return "no checks ran on it"
    waiting = [r["name"] for r in runs if r.get("status") != "completed"]
    if waiting:
        return "checks still running: " + ", ".join(sorted(waiting))
    failed = [f"{r['name']} ({r.get('conclusion')})" for r in runs if r.get("conclusion") not in PASSED]
    if failed:
        return "checks did not pass: " + ", ".join(sorted(failed))
    return None


def busy_problem(output: str) -> str | None:
    """The run store's answer, read: None when nothing is running and the lock is free."""
    answers = [line for line in output.strip().splitlines() if line.startswith("{")]
    if len(answers) != 1:
        return "could not read the run store (is `railway` linked and logged in?)"
    state = json.loads(answers[0])
    if not isinstance(state, dict) or any(not isinstance(state.get(k), list) for k in ("open", "lock")):
        raise ReleaseError("malformed run-store response")
    if state["open"]:
        runs = ", ".join(f"#{r['ticket_id']} rev {r['revision']}" for r in state["open"])
        return f"a run is in flight ({runs}): a deploy would end it"
    if state["lock"]:
        held = ", ".join(f"#{r['ticket_id']} rev {r['revision']}" for r in state["lock"])
        return f"the dispatch lock is held ({held})"
    return None


def latest(a: argparse.Namespace) -> dict:
    items = json.loads(sh(["railway", "deployment", "list", "--service", a.service,
                           "--project", a.project, "--environment", a.environment, "--limit", "1", "--json"]))
    if not items or not isinstance(items, list) or not isinstance(items[0], dict):
        raise ReleaseError("no Railway deployment found")
    item = items[0]
    if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", item.get("id", "")):
        raise ReleaseError("unrecognized Railway deployment ID")
    if not isinstance(item.get("meta"), dict):
        raise ReleaseError("unrecognized Railway deployment")
    if item["meta"].get("repo") != REPO or item["meta"].get("branch") != "release":
        raise ReleaseError("Railway deployment is not from montymi/symphony release")
    return item


def verify_rollout(a: argparse.Namespace, target: str, old_id: str | None) -> None:
    """The branch can already point at a build that failed. Verify even on a retry."""
    until = time.monotonic() + 15 * 60
    previous = None
    while time.monotonic() < until:
        item = latest(a)
        if item["id"] != old_id:
            state = item.get("status")
            if item["meta"].get("commitHash") != target:
                raise ReleaseError("another Railway deployment is latest, cannot verify the requested commit")
            if state == "SUCCESS":
                print(f"Railway deployment {item['id']} succeeded for {target}")
                return
            if state not in {"INITIALIZING", "QUEUED", "WAITING", "BUILDING", "DEPLOYING"}:
                raise ReleaseError(f"Railway deployment {item['id']} is {state}, inspect before retrying")
            if state != previous:
                print(f"Railway {item['id']} {state}", flush=True)
                previous = state
        time.sleep(10)
    raise ReleaseError("release branch updated, Railway rollout unconfirmed after 15 minutes. Inspect before retrying")


def check_refs(current: str, target: str) -> None:
    refs = {name: sha for sha, name in (line.split() for line in
            sh(["git", "ls-remote", "origin", "refs/heads/main", "refs/heads/release"]).splitlines())}
    if refs != {"refs/heads/main": target, "refs/heads/release": current}:
        raise ReleaseError("main or release moved, review the new commit first")


def check_revision(current: str, target: str) -> None:
    check_refs(current, target)
    report = json.loads(sh(["gh", "api", f"repos/{REPO}/commits/{target}/check-runs?per_page=100"]))
    runs = report.get("check_runs", [])
    if not isinstance(runs, list) or not runs or report.get("total_count") != len(runs):
        raise ReleaseError("missing or incomplete check results")
    runs = gating(runs)
    if why := checks_problem(runs):
        raise ReleaseError(f"{target[:12]}: {why}")
    required = {"build", "worker-python", "make-all"}
    missing = required - {r["name"] for r in runs if r["conclusion"] == "success"}
    if missing:
        raise ReleaseError("missing successful checks: " + ", ".join(sorted(missing)))


def hold(a: argparse.Namespace, deployment: str, target: str, bootstrap: bool) -> str | None:
    ssh = ["railway", "ssh", "--service", a.service, "--project", a.project,
           "--environment", a.environment, "--", "node"]
    if bootstrap:
        return busy_problem(sh(ssh + ["-e", BUSY_QUERY]))
    raw = sh(ssh + ["/app/worker/hold-release.mjs", deployment, target])
    answers = [line for line in raw.splitlines() if line.startswith("{")]
    if len(answers) != 1:
        raise ReleaseError("expected one controller acknowledgement")
    decision = json.loads(answers[0])
    if (not isinstance(decision, dict) or decision.get("deploymentId") != deployment
            or decision.get("commit") != target):
        raise ReleaseError("missing or mismatched controller acknowledgement")
    if (decision.get("held") is True and type(decision.get("expires_at")) is int
            and decision["expires_at"] > (time.time() + 20 * 60) * 1000):
        return None
    if decision.get("held") is False and decision.get("reason") in ("open_run", "dispatch_locked", "draining"):
        return decision["reason"]
    raise ReleaseError("controller did not confirm a fresh release hold")


def release(a: argparse.Namespace) -> int:
    sh(["git", "fetch", "-q", "origin", "main", "release"])
    target = sh(["git", "rev-parse", "origin/main"]).strip()
    current = sh(["git", "rev-parse", "origin/release"]).strip()
    if a.sha is not None and a.sha != target:
        raise ReleaseError(f"requested SHA differs from main ({target})")
    if target == current:
        a.promotion_possible = True
        verify_rollout(a, target, None)
        return 0
    if subprocess.run(["git", "merge-base", "--is-ancestor", current, target], check=False).returncode:
        raise ReleaseError(f"release ({current[:12]}) is not an ancestor of main")
    bootstrap = not sh(["git", "ls-tree", "--name-only", current, "--", HOLD_SCRIPT]).strip()
    if bootstrap and not a.force_busy:
        print("Old controller has no release hold support. Using its read-only lock check.", flush=True)
    deadline = time.monotonic() + a.wait
    while True:
        check_revision(current, target)
        old = latest(a)
        if old.get("status") != "SUCCESS" or old["meta"].get("commitHash") != current:
            raise ReleaseError("the current release is not the latest successful Railway deployment")
        if a.force_busy:
            print("WARNING: operator override, skipping the live lock check and hold", file=sys.stderr)
            break
        reason = hold(a, old["id"], target, bootstrap)
        if not reason:
            break
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ReleaseError(reason)
        print(f"Waiting for {target[:12]} ({reason})", flush=True)
        time.sleep(min(30, remaining))
        if time.monotonic() >= deadline:
            raise ReleaseError(f"timed out waiting for {reason}")
    check_refs(current, target)
    a.promotion_possible = True
    sh(["git", "push", "origin", f"{target}:refs/heads/release"])
    print(f"Promoted {target}, waiting for Railway", flush=True)
    verify_rollout(a, target, old["id"])
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--service", default="1fd1e857-0feb-4f7c-91f3-7da02eed4fe6")
    p.add_argument("--project", default="474cbe66-f247-4d34-a446-9f7c66439a46")
    p.add_argument("--environment", default="production")
    p.add_argument("--sha", help="require this exact full SHA at the tip of main")
    p.add_argument("--wait", type=int, default=0, metavar="SECONDS", help="wait this long for a busy controller")
    p.add_argument("--force-busy", action="store_true", help="release although a run is open or the lock is held")
    a = p.parse_args(argv)
    # Exit 3 tells the operator a push was never attempted. Anything ambiguous
    # after this boundary must be verified before any new promotion.
    a.promotion_possible = False
    if a.wait < 0 or (a.wait and a.force_busy):
        p.error("--wait must be nonnegative and cannot be combined with --force-busy")
    try:
        return release(a)
    except subprocess.TimeoutExpired:
        print("release command timed out. Verify Railway and release before retrying", file=sys.stderr)
    except (ReleaseError, OSError, ValueError, KeyError, TypeError) as e:
        print(f"release not confirmed: {e}", file=sys.stderr)
    return 1 if a.promotion_possible else 3


if __name__ == "__main__":
    sys.exit(main())
