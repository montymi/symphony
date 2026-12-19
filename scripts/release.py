#!/usr/bin/env python3
"""Release Symphony's runner: the gate between a merge and a deploy.

Railway deploys the Symphony service from the branch ``release``, never from ``main``, because a
restart ends the run in flight (its claim then waits out the 30-minute lease). This script
fast-forwards ``release`` to ``origin/main`` only when:

1. ``release`` is behind ``main`` (nothing on ``release`` that ``main`` lacks);
2. every check GitHub ran on that commit passed (skipped is fine; none at all is not);
3. no run is open and the dispatch lock is free, read from the run store in production.

Then it pushes, and Railway deploys the commit. ``--force-busy`` is the explicit way past (3),
for when the run in flight is already lost.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys

REPO = "montymi/symphony"
PASSED = {"success", "skipped", "neutral"}
# Read-only: how many runs are open and who holds the dispatch lock, as one JSON line.
BUSY_QUERY = (
    "const {DatabaseSync}=require('node:sqlite');"
    "const d=new DatabaseSync('/identity/symphony-runs/runs.sqlite',{readOnly:true});"
    "const open=d.prepare(\"select name,ticket_id,revision,state from runs where state!='stopped'\").all();"
    "const lock=d.prepare('select ticket_id,revision from dispatch_lock').all();"
    "console.log(JSON.stringify({open,lock}))"
)


class ReleaseError(Exception):
    pass


def sh(cmd: list[str], check: bool = True) -> str:
    r = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if check and r.returncode != 0:
        raise ReleaseError(f"{' '.join(cmd[:3])} failed: {(r.stderr or r.stdout).strip()[-300:]}")
    return r.stdout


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
    line = next((l for l in reversed(output.strip().splitlines()) if l.startswith("{")), None)
    if line is None:
        return "could not read the run store (is `railway` linked and logged in?)"
    state = json.loads(line)
    if state["open"]:
        runs = ", ".join(f"#{r['ticket_id']} rev {r['revision']}" for r in state["open"])
        return f"a run is in flight ({runs}): a deploy would end it"
    if state["lock"]:
        held = ", ".join(f"#{r['ticket_id']} rev {r['revision']}" for r in state["lock"])
        return f"the dispatch lock is held ({held})"
    return None


def release(a: argparse.Namespace) -> int:
    sh(["git", "fetch", "-q", "origin", "main", "release"])
    main = sh(["git", "rev-parse", "origin/main"]).strip()
    current = sh(["git", "rev-parse", "origin/release"]).strip()
    if main == current:
        print(f"release is already {main[:12]}: nothing to deploy")
        return 0
    if subprocess.run(["git", "merge-base", "--is-ancestor", current, main], check=False).returncode:
        raise ReleaseError(f"release ({current[:12]}) is not behind main: it holds commits main lacks")
    runs = json.loads(sh(["gh", "api", f"repos/{REPO}/commits/{main}/check-runs?per_page=100"]))
    if why := checks_problem(runs.get("check_runs", [])):
        raise ReleaseError(f"{main[:12]}: {why}")
    if not a.force_busy:
        out = sh(["railway", "ssh", "--service", a.service, "--project", a.project,
                  "--environment", a.environment, "--", "node", "-e", BUSY_QUERY], check=False)
        if why := busy_problem(out):
            raise ReleaseError(why + " (--force-busy to release anyway)")
    log = sh(["git", "log", "--oneline", f"{current}..{main}"]).strip()
    sh(["git", "push", "origin", f"{main}:refs/heads/release"])
    print(f"released {main[:12]}:\n{log}\nRailway deploys it now.")
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--service", default="1fd1e857-0feb-4f7c-91f3-7da02eed4fe6")
    p.add_argument("--project", default="474cbe66-f247-4d34-a446-9f7c66439a46")
    p.add_argument("--environment", default="production")
    p.add_argument("--force-busy", action="store_true", help="release although a run is open or the lock is held")
    a = p.parse_args(argv)
    try:
        return release(a)
    except ReleaseError as e:
        print(f"release refused: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
