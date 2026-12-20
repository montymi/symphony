"""Local, durable handoff. Store target and outcome only, never credentials or tool output."""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import sqlite3
import time
from contextlib import closing
from pathlib import Path

SHA = re.compile(r"[a-f0-9]{40}")
REQUEST = re.compile(r"[a-f0-9]{32}")


class QueueError(Exception):
    """A request cannot be accepted or processed."""


def receipt(row: sqlite3.Row) -> dict:
    return {
        "service": "symphony", "environment": "production",
        **{k: row[k] for k in ("request_id", "sha", "state", "code", "deployment_id",
                              "created_at", "updated_at")},
    }


class Queue:
    def __init__(self, path: str | Path):
        self.path = Path(path)
        if not self.path.is_absolute() or self.path.is_symlink():
            raise QueueError("use an absolute local queue path")
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.path.parent.stat().st_mode & 0o077:
            raise QueueError("use a private queue directory (0700)")
        fd = os.open(self.path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        os.close(fd)
        if not self.path.is_file() or self.path.stat().st_mode & 0o077:
            raise QueueError("use a private queue file (0600)")
        with closing(self.connect()) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS releases (
                    request_id TEXT PRIMARY KEY, issuer TEXT NOT NULL, subject TEXT NOT NULL,
                    sha TEXT NOT NULL UNIQUE, state TEXT NOT NULL
                    CHECK (state IN ('queued','running','blocked','unconfirmed','succeeded','abandoned')),
                    code TEXT, deployment_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
                );
                CREATE UNIQUE INDEX IF NOT EXISTS one_promotion ON releases ((1))
                    WHERE state IN ('running','unconfirmed');
            """)

    def connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=5)
        db.row_factory = sqlite3.Row
        return db

    @staticmethod
    def version(issuer: str, subject: str, sha: str) -> str:
        # The authorized effect is to request this exact target once. The executor
        # rechecks the changing branch, checks, deployment and lock at promotion.
        scope = ["zeus.release@1", "symphony", "production", issuer, subject, sha]
        return hashlib.sha256(json.dumps(scope, separators=(",", ":")).encode()).hexdigest()

    def submit(self, issuer: str, subject: str, sha: str) -> dict:
        if not issuer or not subject or not SHA.fullmatch(sha):
            raise QueueError("invalid request")
        now = int(time.time())
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("""INSERT INTO releases
                (request_id, issuer, subject, sha, state, created_at, updated_at)
                VALUES (?,?,?,?,'queued',?,?) ON CONFLICT(sha) DO NOTHING""",
                (secrets.token_hex(16), issuer, subject, sha, now, now))
            row = db.execute("SELECT * FROM releases WHERE sha=? AND issuer=? AND subject=?",
                             (sha, issuer, subject)).fetchone()
            if not row:
                raise QueueError("request unavailable")
            return receipt(row)

    def lookup(self, issuer: str, subject: str, request_id: str) -> dict | None:
        with closing(self.connect()) as db:
            row = db.execute("SELECT * FROM releases WHERE issuer=? AND subject=? AND request_id=?",
                             (issuer, subject, request_id)).fetchone()
            return receipt(row) if row else None

    def next_target(self, issuer: str, subject: str) -> str | None:
        """Reconcile an interrupted attempt before considering a fresh one."""
        with closing(self.connect()) as db:
            row = db.execute("""SELECT sha FROM releases WHERE issuer=? AND subject=?
                AND state IN ('running','unconfirmed','queued')
                ORDER BY (state='queued'), created_at, rowid LIMIT 1""", (issuer, subject)).fetchone()
            return row["sha"] if row else None

    def claim(self, issuer: str, subject: str, sha: str, *, retry: bool = False) -> dict | None:
        """Claim a single operator-authorized target. Interrupted work is read back only."""
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM releases WHERE issuer=? AND subject=? AND sha=?",
                             (issuer, subject, sha)).fetchone()
            if not row:
                return None
            before = receipt(row)
            if row["state"] == "queued" and retry:
                raise QueueError("only a blocked request can be retried")
            if row["state"] == "queued" and not 0 <= time.time() - row["created_at"] < 900:
                db.execute("""UPDATE releases SET state='blocked',code='request_expired',updated_at=?
                              WHERE request_id=?""", (int(time.time()), row["request_id"]))
                return receipt(db.execute("SELECT * FROM releases WHERE request_id=?", (row["request_id"],)).fetchone())
            if row["state"] == "queued" or (retry and row["state"] == "blocked"):
                try:
                    db.execute("""UPDATE releases SET state='running', code=NULL, updated_at=?
                                  WHERE request_id=?""", (int(time.time()), row["request_id"]))
                except sqlite3.IntegrityError as conflict:
                    raise QueueError("another release needs verification first") from conflict
            return before

    def finish(self, request_id: str, sha: str, result: dict) -> dict:
        with closing(self.connect()) as db, db:
            changed = db.execute("""UPDATE releases SET state=?, code=?, deployment_id=?, updated_at=?
                 WHERE request_id=? AND sha=? AND state IN ('running','unconfirmed')""",
                 (result["state"], result["code"], result["deployment_id"], int(time.time()), request_id, sha))
            if changed.rowcount != 1:
                raise QueueError("release changed during execution")
            return receipt(db.execute("SELECT * FROM releases WHERE request_id=?", (request_id,)).fetchone())

    def abandon(self, issuer: str, subject: str, sha: str, request_id: str) -> dict:
        """Local incident closure only. This closes the slot without asserting a deployment outcome."""
        with closing(self.connect()) as db, db:
            changed = db.execute("""UPDATE releases SET state='abandoned',code='operator_closed',updated_at=?
                WHERE request_id=? AND sha=? AND issuer=? AND subject=? AND state='unconfirmed'""",
                (int(time.time()), request_id, sha, issuer, subject))
            if changed.rowcount != 1:
                raise QueueError("no matching unconfirmed release")
            return receipt(db.execute("SELECT * FROM releases WHERE request_id=?", (request_id,)).fetchone())
