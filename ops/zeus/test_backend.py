"""Operator adapter tests. Neither provider nor the network is contacted."""
import json
import subprocess
import sys
import unittest
from unittest.mock import patch

from ops.zeus import backend


class BackendTest(unittest.TestCase):
    target = "a" * 40
    old = "b" * 40
    deployment = "11111111-2222-4333-8444-555555555555"
    origin = "https://github.com/montymi/symphony.git"
    scope = ("--project", "474cbe66-f247-4d34-a446-9f7c66439a46",
             "--service", "1fd1e857-0feb-4f7c-91f3-7da02eed4fe6", "--environment", "production")

    def setUp(self):
        self.fetch = self.push = self.origin
        self.main, self.release = self.target, self.old
        self.item = {"id": self.deployment, "status": "SUCCESS",
                     "meta": {"branch": "release", "repo": "montymi/symphony", "commitHash": self.target}}
        self.result = {"state": "succeeded", "code": "verified", "deployment_id": self.deployment}
        self.exit_code = 0
        self.promotions = 0
        self.move_ref = True
        self.run = self.enterContext(patch.object(subprocess, "run", side_effect=self.command))
        self.http = self.enterContext(patch.object(backend.http.client, "HTTPSConnection"))
        self.response = self.http.return_value.getresponse.return_value
        self.response.status = 200
        self.response.headers.get_content_type.return_value = "application/json"
        self.response.read.return_value = b'{"status":"ok","mode":"bootstrap","dispatch":false}'

    def command(self, args, **kwargs):
        self.assertIs(kwargs["shell"], False)
        self.assertIs(kwargs["check"], True)
        self.assertTrue(kwargs["capture_output"])
        self.assertEqual(kwargs["stdin"], subprocess.DEVNULL)
        self.assertEqual(kwargs["cwd"], backend.ROOT)
        self.assertEqual(kwargs["env"]["GH_HOST"], "github.com")
        if args == ("git", "remote", "get-url", "--all", "origin"):
            out = self.fetch
        elif args == ("git", "remote", "get-url", "--push", "--all", "origin"):
            out = self.push
        elif args == ("git", "ls-remote", "--refs", "origin", "refs/heads/main", "refs/heads/release"):
            out = f"{self.main} refs/heads/main\n{self.release} refs/heads/release"
        elif args == ("railway", "deployment", "list", *self.scope, "--limit", "1", "--json"):
            out = json.dumps([self.item])
        elif args[0] == sys.executable:
            self.assertEqual(args, (sys.executable, "-I", "-B", str(backend.ROOT / "scripts" / "release.py"),
                                    "--sha", self.target, "--wait", "1200", *self.scope))
            self.assertEqual(kwargs["timeout"], 2700)
            self.promotions += 1
            if self.exit_code:
                raise subprocess.CalledProcessError(self.exit_code, args, b"private data", b"private error")
            if self.move_ref:
                self.release = self.target
            out = "sensitive release output"
        else:
            self.fail(f"unexpected command {args}")
        return subprocess.CompletedProcess(args, 0, (out + "\n").encode())

    def test_one_pinned_promotion_then_only_observation_even_when_main_advances(self):
        self.push = "git@github.com:montymi/symphony.git"
        self.assertEqual(backend.execute(self.target), self.result)
        self.http.assert_called_once_with("symphony.montymi.com", timeout=10)
        self.http.return_value.request.assert_called_once_with("GET", "/healthz", headers={"Cache-Control": "no-cache"})
        self.http.return_value.close.assert_called_once()
        self.main = "c" * 40
        self.assertEqual(backend.execute(self.target), self.result)
        self.assertEqual(backend.reconcile(self.target), self.result)
        self.assertEqual(self.promotions, 1)

    def test_no_command_for_invalid_sha(self):
        for sha in (None, 3, "", "0123456", self.target.upper(), self.target + "\n", "--force-busy"):
            self.assertEqual(backend.execute(sha), {"state": "blocked", "code": "invalid_sha", "deployment_id": None})
        self.run.assert_not_called()

    def test_refuses_wrong_and_multiple_fetch_or_push_remotes(self):
        for key in ("fetch", "push"):
            for url in ("https://example.net/montymi/symphony", self.origin + "\n" + self.origin,
                        "https://github.com/montymi/symphony-extra", "https://user:secret@github.com/montymi/symphony"):
                with self.subTest(key=key, url=url):
                    setattr(self, key, url)
                    self.assertEqual(backend.execute(self.target)["code"], "wrong_origin")
                    self.assertEqual(backend.reconcile(self.target)["state"], "unconfirmed")
                    setattr(self, key, self.origin)
        self.assertEqual(self.promotions, 0)

    def test_stale_main_and_unpromoted_reconciliation_cannot_write(self):
        self.assertEqual(backend.reconcile(self.target)["state"], "unconfirmed")
        self.main = "c" * 40
        self.assertEqual(backend.execute(self.target)["code"], "stale_sha")
        self.assertEqual(self.promotions, 0)
        self.http.assert_not_called()

    def test_only_an_explicit_pre_push_refusal_can_be_retried(self):
        for code in (3, 1, 2, -9):
            self.exit_code = code
            state, reason = ("blocked", "gate_refused") if code == 3 else ("unconfirmed", "release_unconfirmed")
            self.assertEqual(backend.execute(self.target), {"state": state, "code": reason, "deployment_id": None})
            self.assertEqual(backend.reconcile(self.target)["state"], "unconfirmed")
        self.assertEqual(self.promotions, 4)
        self.http.assert_not_called()

    def test_timeout_followed_by_read_only_recovery(self):
        def slow(args, **kwargs):
            if args[0] == sys.executable:
                self.release = self.target
                raise subprocess.TimeoutExpired(args, 2700, output=b"private diagnostic")
            return self.command(args, **kwargs)

        self.run.side_effect = slow
        self.assertEqual(backend.execute(self.target),
                         {"state": "unconfirmed", "code": "provider_unavailable", "deployment_id": None})
        self.assertEqual(backend.reconcile(self.target), self.result)
        self.assertEqual(sum(c.args[0][0] == sys.executable for c in self.run.call_args_list), 1)

    def test_script_success_without_a_matching_release_ref_is_unconfirmed(self):
        self.move_ref = False
        self.assertEqual(backend.execute(self.target)["state"], "unconfirmed")
        self.http.assert_not_called()

    def test_match_deployment_source_commit_uuid_and_state_before_probing(self):
        self.release = self.target
        good = self.item
        for key, value in (("branch", "main"), ("repo", "other/project"), ("commitHash", self.old)):
            self.item = {**good, "meta": {**good["meta"], key: value}}
            self.assertEqual(backend.reconcile(self.target)["state"], "unconfirmed")
        for item in (None, {}, {**good, "id": "private text"}, {**good, "status": "BUILDING"},
                     {**good, "status": "FAILED"}):
            self.item = item
            self.assertEqual(backend.execute(self.target)["state"], "unconfirmed")
        self.assertEqual(self.promotions, 0)
        self.http.assert_not_called()

    def test_bootstrap_must_respond_on_the_fixed_origin_without_redirects(self):
        self.release = self.target
        for status, body in ((302, b"redirect"), (200, b""), (200, b"X" * 4097),
                             (200, b'{"status":"ok"}'), (503, b'{"status":"ok","mode":"bootstrap","dispatch":false}')):
            self.response.status = status
            self.response.read.return_value = body
            self.assertEqual(backend.reconcile(self.target),
                             {"state": "unconfirmed", "code": "health_unconfirmed", "deployment_id": self.deployment})
        self.http.side_effect = TimeoutError("private diagnostic")
        self.assertEqual(backend.reconcile(self.target)["code"], "health_unconfirmed")
        self.assertEqual(self.promotions, 0)

    def test_branch_moves_during_health_check(self):
        self.release = self.target

        def moved(_):
            self.release = "d" * 40
            return b'{"status":"ok","mode":"bootstrap","dispatch":false}'

        self.response.read.side_effect = moved
        self.assertEqual(backend.reconcile(self.target)["code"], "release_unconfirmed")
        self.assertEqual(self.promotions, 0)

    def test_failed_preflight_is_distinct_from_lost_reconciliation(self):
        self.run.side_effect = FileNotFoundError("private credentials")
        for fn, state in ((backend.execute, "blocked"), (backend.reconcile, "unconfirmed")):
            self.assertEqual(fn(self.target), {"state": state, "code": "provider_unavailable", "deployment_id": None})
