"""Execute an exact Symphony request or watch one owner’s production release queue."""
from __future__ import annotations

import argparse
import fcntl
import json
import os
import sqlite3
import sys
import time
from contextlib import contextmanager

from . import backend
from .queue import Queue, QueueError, REQUEST, SHA


@contextmanager
def exclusive(queue: Queue):
    # One worker per local spool. Survives a crash without relying on an expiring
    # worker lease. A persisted running request must still be reconciled.
    fd = os.open(str(queue.path) + ".worker", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise QueueError("a release worker is active") from exc
        yield
    finally:
        os.close(fd)


def process(queue: Queue, issuer: str, subject: str, sha: str, *, retry: bool = False) -> dict | None:
    if not SHA.fullmatch(sha) or not issuer or not subject:
        raise QueueError("invalid release scope")
    with exclusive(queue):
        job = queue.claim(issuer, subject, sha, retry=retry)
        if not job or job["state"] in {"succeeded", "abandoned"} or (job["state"] == "blocked" and not retry):
            return job
        # Only a full SHA reaches the adapter. The adapter independently checks
        # the origin and the live refs. A lost response can only trigger a read.
        verify_only = job["state"] in {"running", "unconfirmed"}
        try:
            outcome = backend.reconcile(sha) if verify_only else backend.execute(sha)
        except Exception:
            outcome = {"state": "unconfirmed", "code": "worker_interrupted", "deployment_id": None}
        return queue.finish(job["request_id"], sha, outcome)


def watch(queue: Queue, issuer: str, subject: str) -> None:
    """Single trusted host. No provider calls when the queue is empty."""
    while True:
        sha = queue.next_target(issuer, subject)
        if sha:
            job = process(queue, issuer, subject, sha)
            if job:
                print(json.dumps(job, sort_keys=True), flush=True)
                if job["state"] == "unconfirmed":
                    # No unattended retry after a possible write. Resolve by
                    # running the same target in one-shot mode to recheck it.
                    raise QueueError("verification needed before the next promotion")
        time.sleep(5)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="verb", required=True)
    once = commands.add_parser("release", help="process or verify one exact queued target")
    once.add_argument("service", choices=["symphony"])
    once.add_argument("sha", help="operator-approved full commit SHA")
    once.add_argument("--retry-blocked", action="store_true", help="approve a retry after a pre-push refusal")
    listen = commands.add_parser("watch", help="dedicated host only, after owner approval policy is active")
    listen.add_argument("service", choices=["symphony"])
    listen.add_argument("--accept-owner-requests", action="store_true", required=True,
                        help="trust this private spool for automatic Symphony promotions")
    close = commands.add_parser("abandon", help="close an unresolved incident locally, never requeue it")
    close.add_argument("service", choices=["symphony"])
    close.add_argument("sha")
    close.add_argument("request_id")
    close.add_argument("--verified-no-active-rollout", action="store_true", required=True)
    args = parser.parse_args(argv)
    if args.verb != "watch" and not SHA.fullmatch(args.sha):
        parser.error("use a full lowercase SHA")
    try:
        queue = Queue(os.environ["ZEUS_DB"])
        issuer, subject = os.environ["ZEUS_AUTH_ISSUER"], os.environ["ZEUS_OWNER_SUBJECT"]
        if not issuer.startswith("https://") or not subject or subject == "*":
            raise QueueError("configure a trusted issuer and a single owner")
        if args.verb == "watch":
            watch(queue, issuer, subject)
            return 0
        if args.verb == "abandon":
            if not REQUEST.fullmatch(args.request_id):
                raise QueueError("use the exact request ID")
            with exclusive(queue):
                job = queue.abandon(issuer, subject, args.sha, args.request_id)
            print(json.dumps(job, sort_keys=True))
            return 0
        job = process(queue, issuer, subject, args.sha, retry=args.retry_blocked)
        if not job:
            raise QueueError("no matching Styx request")
        print(json.dumps(job, sort_keys=True))
        return 0 if job["state"] == "succeeded" else 1
    except QueueError as exc:
        print(str(exc), file=sys.stderr)
    except (KeyError, OSError, sqlite3.Error):
        print("check the operator settings and local queue", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
