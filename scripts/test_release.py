import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(__file__))
import release  # noqa: E402


def run(name, status='completed', conclusion='success'):
    return {'name': name, 'status': status, 'conclusion': conclusion}


class ReleaseGuard(unittest.TestCase):
    def test_standalone_binary_builds_do_not_gate_a_release_but_everything_else_does(self):
        runs = [run('build'), run('nightly / build-macos_arm64', 'in_progress', None), run('nightly / release', conclusion='failure')]
        self.assertEqual([r['name'] for r in release.gating(runs)], ['build'])
        self.assertIsNone(release.checks_problem(release.gating(runs)))
        # a check that merely resembles the prefix, or any other failure, still stops a release
        self.assertIn('did not pass', release.checks_problem(release.gating([run('build'), run('nightly-lint', conclusion='failure')])))
        self.assertIn('still running', release.checks_problem(release.gating([run('build', 'queued', None)])))
        self.assertEqual(release.gating([]), [])

    def test_checks_must_exist_finish_and_pass(self):
        self.assertEqual(release.checks_problem([]), 'no checks ran on it')
        self.assertIn('still running: b', release.checks_problem([run('a'), run('b', 'in_progress', None)]))
        self.assertIn('did not pass: b (failure)', release.checks_problem([run('a'), run('b', conclusion='failure')]))
        self.assertIsNone(release.checks_problem([run('a'), run('b', conclusion='skipped')]))

    def test_an_open_run_or_a_held_lock_stops_a_release(self):
        self.assertIsNone(release.busy_problem('noise\n'+json.dumps({'open': [], 'lock': []})+'\n'))
        busy = json.dumps({'open': [{'ticket_id': 30, 'revision': 9}], 'lock': []})
        self.assertIn('in flight (#30 rev 9)', release.busy_problem(busy))
        held = json.dumps({'open': [], 'lock': [{'ticket_id': 30, 'revision': 9}]})
        self.assertIn('lock is held (#30 rev 9)', release.busy_problem(held))

    def test_an_unreadable_store_is_never_read_as_idle(self):
        self.assertIn('could not read', release.busy_problem(''))
        self.assertIn('could not read', release.busy_problem('Error: not logged in'))

    def test_actual_read_only_query_blocks_every_unresolved_state(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)/'runs.sqlite'
            with sqlite3.connect(path) as db:
                db.executescript('CREATE TABLE runs(name TEXT,ticket_id INTEGER,revision INTEGER,state TEXT);'
                                 'CREATE TABLE dispatch_lock(ticket_id INTEGER,revision INTEGER);')
                for i, state in enumerate(['reserved', 'starting', 'running', 'stopping', 'stopped']):
                    db.execute('INSERT INTO runs VALUES(?,?,1,?)', (state, i+1, state))
            query = release.BUSY_QUERY.replace('/identity/symphony-runs/runs.sqlite', str(path))
            output = subprocess.check_output(['node', '-e', query], text=True)
            self.assertEqual({r['state'] for r in json.loads(output)['open']},
                             {'reserved', 'starting', 'running', 'stopping'})
            self.assertIn('in flight', release.busy_problem(output))
            with sqlite3.connect(path) as db:
                db.execute("UPDATE runs SET state='stopped'")
            self.assertIsNone(release.busy_problem(subprocess.check_output(['node', '-e', query], text=True)))


class Promotion(unittest.TestCase):
    previous = "b" * 40
    target = "c" * 40
    before = "11111111-1111-4111-8111-111111111111"
    after = "22222222-2222-4222-8222-222222222222"

    def setUp(self):
        self.args = SimpleNamespace(service="runner", project="app", environment="production",
                                    force_busy=False, wait=0, sha=self.target)
        self.checks = [run("worker-python"), run("build"), run("make-all")]
        self.release_tip = self.previous
        self.active = self.previous
        self.main = self.target
        self.deployment_states = ["SUCCESS"]
        self.holds = [{"held": True, "expires_at": 2_000_000}]
        self.commands = []
        self.bootstrap = False
        self.lock_json = '{"open":[],"lock":[]}'
        self.now = 0
        self.enter_patches()

    def enter_patches(self):
        for mocker in (patch.object(release, "sh", side_effect=self.command),
                       patch.object(release.subprocess, "run", return_value=SimpleNamespace(returncode=0)),
                       patch.object(release.time, "time", return_value=0),
                       patch.object(release.time, "monotonic", side_effect=lambda: self.now),
                       patch.object(release.time, "sleep", side_effect=self.elapse)):
            mocker.start()
            self.addCleanup(mocker.stop)

    def elapse(self, seconds):
        self.now += seconds

    def command(self, cmd):
        self.commands.append(cmd)
        if cmd[:2] == ["git", "fetch"]:
            return ""
        if cmd[:2] == ["git", "rev-parse"]:
            return self.target if cmd[-1] == "origin/main" else self.release_tip
        if cmd[:2] == ["git", "ls-tree"]:
            return "" if self.bootstrap else release.HOLD_SCRIPT
        if cmd[:2] == ["git", "ls-remote"]:
            return f"{self.main} refs/heads/main\n{self.release_tip} refs/heads/release"
        if cmd[:2] == ["gh", "api"]:
            self.assertIn(self.target, cmd[-1])
            return json.dumps({"total_count": len(self.checks), "check_runs": self.checks})
        if cmd[:2] == ["railway", "deployment"]:
            deployed = self.release_tip == self.target
            return json.dumps([{"id": self.after if deployed else self.before,
                                "status": self.deployment_states.pop(0) if deployed else "SUCCESS",
                                "meta": {"repo": release.REPO, "branch": "release",
                                         "commitHash": self.target if deployed else self.active}}])
        if cmd[:2] == ["railway", "ssh"]:
            if self.bootstrap:
                self.assertEqual(cmd[-1], release.BUSY_QUERY)
                return self.lock_json
            self.assertEqual(cmd[-3:], ["/app/worker/hold-release.mjs", self.before, self.target])
            return json.dumps({"commit": self.target, "deploymentId": self.before, **self.holds.pop(0)})
        if cmd[:2] == ["git", "push"]:
            self.assertEqual(cmd, ["git", "push", "origin", self.target + ":refs/heads/release"])
            self.release_tip = self.target
            return ""
        self.fail(cmd)

    def count(self, prefix):
        return sum(cmd[:2] == prefix.split() for cmd in self.commands)

    def test_rechecks_before_push_and_watches_exact_deployment(self):
        self.args.wait = 120
        self.holds.insert(0, {"held": False, "reason": "open_run"})
        self.deployment_states = ["BUILDING", "DEPLOYING", "SUCCESS"]
        self.assertEqual(release.release(self.args), 0)
        self.assertEqual(self.count("git push"), 1)
        self.assertEqual(self.count("gh api"), 2)
        self.assertEqual(self.count("railway deployment"), 5)
        self.assertEqual(self.now, 50)

    def test_no_push_on_malformed_stale_or_busy_hold(self):
        for decision in ({}, {"held": False, "reason": "dispatch_locked"},
                         {"held": False, "reason": "draining"}, {"held": True, "expires_at": 100},
                         {"held": True, "expires_at": 2_000_000, "deploymentId": self.after},
                         {"held": True, "expires_at": 2_000_000, "commit": self.previous}):
            with self.subTest(decision=decision), self.assertRaises(release.ReleaseError):
                self.holds = [decision]
                release.release(self.args)
        self.assertEqual(self.count("git push"), 0)

    def test_no_drain_if_main_moves_or_railway_differs_or_required_check_absent(self):
        self.main = self.previous
        with self.assertRaisesRegex(release.ReleaseError, "moved"):
            release.release(self.args)
        self.main = self.target
        self.active = self.target
        with self.assertRaisesRegex(release.ReleaseError, "Railway deployment"):
            release.release(self.args)
        self.active = self.previous
        self.checks.pop()
        with self.assertRaisesRegex(release.ReleaseError, "make-all"):
            release.release(self.args)
        self.assertEqual(self.count("railway ssh"), 0)
        self.assertEqual(self.count("git push"), 0)

    def test_pre_migration_store_must_still_be_read_and_idle(self):
        self.bootstrap = True
        for answer in ("", '{"open":false,"lock":[]}', '{"open":[],"lock":[{"ticket_id":30,"revision":14}]}'):
            self.lock_json = answer
            with self.assertRaises(release.ReleaseError):
                release.release(self.args)
        self.assertEqual(self.count("git push"), 0)
        self.lock_json = '{"open":[],"lock":[]}'
        self.assertEqual(release.release(self.args), 0)
        self.assertEqual(self.count("git push"), 1)

    def test_failed_rollout_is_reported_even_when_release_already_matches(self):
        self.deployment_states = ["FAILED", "CRASHED"]
        for state in ["FAILED", "CRASHED"]:
            with self.assertRaisesRegex(release.ReleaseError, state):
                release.release(self.args)
        self.assertEqual(self.count("git push"), 1)

    def test_incorrect_target_and_unexpected_new_deployment(self):
        self.args.sha = self.previous
        with self.assertRaisesRegex(release.ReleaseError, "requested SHA"):
            release.release(self.args)
        with patch.object(release, "latest", return_value={"id": self.after, "status": "SUCCESS",
                                                          "meta": {"commitHash": "d" * 40}}):
            with self.assertRaisesRegex(release.ReleaseError, "another Railway"):
                release.verify_rollout(self.args, self.target, self.before)
        self.assertEqual(self.count("git push"), 0)

    def test_expired_wait_never_reaches_a_second_hold_or_push(self):
        self.args.wait = 5
        self.holds = [{"held": False, "reason": "open_run"}]
        with self.assertRaisesRegex(release.ReleaseError, "timed out"):
            release.release(self.args)
        self.assertEqual(self.count("railway ssh"), 1)
        self.assertEqual(self.count("git push"), 0)

    def test_moved_branch_after_hold_prevents_push(self):
        def drift(*args):
            self.main = "f" * 40
        with patch.object(release, "hold", side_effect=drift):
            with self.assertRaisesRegex(release.ReleaseError, "moved"):
                release.release(self.args)
        self.assertEqual(self.count("git push"), 0)

    def test_operator_exit_code_distinguishes_refusal_from_ambiguous_push(self):
        self.assertEqual(release.main(["--sha", self.previous]), 3)
        self.deployment_states = ["FAILED", "CRASHED"]
        self.assertEqual(release.main(["--sha", self.target]), 1)
        self.assertEqual(release.main(["--sha", self.target]), 1)
        self.assertEqual(self.count("git push"), 1)

    def test_push_timeout_is_ambiguous(self):
        def lost(cmd):
            if cmd[:2] == ["git", "push"]:
                raise subprocess.TimeoutExpired(cmd, 90)
            return self.command(cmd)
        with patch.object(release, "sh", side_effect=lost):
            self.assertEqual(release.main(["--sha", self.target]), 1)
