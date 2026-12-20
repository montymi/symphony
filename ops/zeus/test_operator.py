"""Test the handoff, including serialization across processes and lost acknowledgements."""
import json
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

import pytest

from . import __main__ as worker
from .queue import Queue, QueueError
from .test_app import ISSUER, OWNER, SHA, WRITE, client, headers

SUCCESS = {"state": "succeeded", "code": "verified",
           "deployment_id": "00000000-0000-4000-8000-000000000001"}
SCOPE = (ISSUER, OWNER, SHA)


@pytest.fixture
def queue(tmp_path):
    return Queue(tmp_path / "private" / "zeus.sqlite")


def test_handoff_from_owner_to_scoped_worker_and_back(queue, monkeypatch, capsys):
    api, auth = client(queue), headers()
    dry = api.post("/styx/run", json={**WRITE, "dry": True}, headers=auth).json()
    request = {**WRITE, "idempotency_key": "first", "version": dry["version"]}
    first = api.post("/styx/run", json=request, headers=auth).json()["result"]
    assert first["state"] == "queued"
    monkeypatch.setenv("ZEUS_DB", str(queue.path))
    monkeypatch.setenv("ZEUS_AUTH_ISSUER", ISSUER)
    monkeypatch.setenv("ZEUS_OWNER_SUBJECT", OWNER)
    with patch.object(worker.backend, "execute", return_value=SUCCESS) as execute:
        assert worker.main(["release", "symphony", "b" * 40]) == 1
        execute.assert_not_called()
        assert worker.main(["release", "symphony", SHA]) == 0
        assert worker.main(["release", "symphony", SHA]) == 0
        execute.assert_called_once_with(SHA)
    command = "status " + first["request_id"]
    result = api.post("/styx/run", json={"q": command, "canonical": command, "expect": "read"},
                      headers=auth).json()["result"]
    assert result == json.loads(capsys.readouterr().out.splitlines()[-1])
    assert result["deployment_id"] == SUCCESS["deployment_id"] and result["state"] == "succeeded"
    assert api.post("/styx/run", json={**request, "idempotency_key": "new"}, headers=auth).json()["result"] == result


def test_one_request_with_different_keys_and_concurrent_submissions(queue):
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(lambda _: queue.submit(*SCOPE), range(12)))
    assert len({r["request_id"] for r in results}) == 1
    with pytest.raises(QueueError):
        queue.submit("https://other.example", OWNER, SHA)
    assert queue.lookup(ISSUER, "other", results[0]["request_id"]) is None
    assert queue.lookup("https://other.example", OWNER, results[0]["request_id"]) is None
    with worker.exclusive(queue), pytest.raises(QueueError, match="active"):
        worker.process(Queue(queue.path), *SCOPE)


def test_no_execution_after_lost_acknowledgement(queue):
    queue.submit(*SCOPE)
    other = (ISSUER, OWNER, "f" * 40)
    queue.submit(*other)
    with patch.object(worker.backend, "execute", side_effect=TimeoutError("sensitive provider output")) as execute:
        uncertain = worker.process(queue, *SCOPE)
        assert uncertain["state"] == "unconfirmed" and "sensitive" not in str(uncertain)
        with pytest.raises(QueueError, match="verification"):
            worker.process(queue, *other)
        with patch.object(worker.backend, "reconcile", return_value=SUCCESS) as verify:
            assert worker.process(Queue(queue.path), *SCOPE, retry=True)["state"] == "succeeded"
            verify.assert_called_once_with(SHA)
        execute.assert_called_once_with(SHA)


def test_crash_during_promotion_recovers_read_only(queue):
    queue.submit(*SCOPE)
    queue.claim(*SCOPE)
    with patch.object(worker.backend, "execute") as execute, \
            patch.object(worker.backend, "reconcile", return_value=SUCCESS) as verify:
        assert worker.process(Queue(queue.path), *SCOPE)["state"] == "succeeded"
        execute.assert_not_called()
        verify.assert_called_once_with(SHA)


def test_only_deliberate_retry_after_confirmed_refusal(queue):
    queue.submit(*SCOPE)
    blocked = {"state": "blocked", "code": "gate_refused", "deployment_id": None}
    with patch.object(worker.backend, "execute", side_effect=[blocked, SUCCESS]) as execute:
        assert worker.process(queue, *SCOPE)["state"] == "blocked"
        assert worker.process(queue, *SCOPE)["state"] == "blocked"
        assert worker.process(queue, *SCOPE, retry=True)["state"] == "succeeded"
        assert execute.call_count == 2


def test_directory_is_private_and_command_cannot_expand_scope(tmp_path):
    path = tmp_path / "public"
    path.mkdir()
    path.chmod(0o755)
    with pytest.raises(QueueError):
        Queue(path / "requests.sqlite")
    for args in (["release", "charon", SHA], ["release", "symphony", "main"],
                 ["release", "symphony", SHA, "--force-busy"]):
        with pytest.raises(SystemExit):
            worker.main(args)


def test_watch_is_opt_in_and_never_processes_another_principal(queue, monkeypatch):
    monkeypatch.setenv("ZEUS_DB", str(queue.path))
    monkeypatch.setenv("ZEUS_AUTH_ISSUER", ISSUER)
    monkeypatch.setenv("ZEUS_OWNER_SUBJECT", OWNER)
    queue.submit(ISSUER, "another", "b" * 40)
    with pytest.raises(SystemExit):
        worker.main(["watch", "symphony"])
    assert queue.next_target(ISSUER, OWNER) is None
    first = queue.submit(*SCOPE)
    with patch.object(worker.backend, "execute", return_value=SUCCESS) as execute, \
            patch.object(worker.time, "sleep", side_effect=KeyboardInterrupt), pytest.raises(KeyboardInterrupt):
        worker.main(["watch", "symphony", "--accept-owner-requests"])
    execute.assert_called_once_with(SHA)
    assert queue.next_target(ISSUER, OWNER) is None
    assert queue.lookup(ISSUER, OWNER, first["request_id"])["state"] == "succeeded"


def test_watch_stops_for_ambiguity_and_recovers_before_new_work(queue):
    queue.submit(*SCOPE)
    with patch.object(worker.backend, "execute", side_effect=TimeoutError), pytest.raises(QueueError):
        worker.watch(queue, ISSUER, OWNER)
    queue.submit(ISSUER, OWNER, "f" * 40)
    assert queue.next_target(ISSUER, OWNER) == SHA
    with patch.object(worker.backend, "reconcile", return_value=SUCCESS) as verify, \
            patch.object(worker.time, "sleep", side_effect=KeyboardInterrupt), pytest.raises(KeyboardInterrupt):
        worker.watch(queue, ISSUER, OWNER)
    verify.assert_called_once_with(SHA)
    assert queue.next_target(ISSUER, OWNER) == "f" * 40


def test_no_delayed_release_after_expiry_or_clock_reversal(queue):
    with patch("time.time", return_value=10000):
        queue.submit(*SCOPE)
        queue.submit(ISSUER, OWNER, "d" * 40)
    with patch.object(worker.backend, "execute") as execute:
        with patch("time.time", return_value=10900):
            assert worker.process(queue, *SCOPE)["code"] == "request_expired"
        with patch("time.time", return_value=9999):
            assert worker.process(queue, ISSUER, OWNER, "d" * 40)["state"] == "blocked"
        execute.assert_not_called()


def test_explicit_incident_closure_never_mutates_or_rearms_the_provider(queue, monkeypatch):
    monkeypatch.setenv("ZEUS_DB", str(queue.path))
    monkeypatch.setenv("ZEUS_AUTH_ISSUER", ISSUER)
    monkeypatch.setenv("ZEUS_OWNER_SUBJECT", OWNER)
    first = queue.submit(*SCOPE)
    args = ["abandon", "symphony", SHA, first["request_id"]]
    with pytest.raises(SystemExit):
        worker.main(args)
    flag = "--verified-no-active-rollout"
    assert worker.main([*args, flag]) == 1
    with patch.object(worker.backend, "execute", side_effect=TimeoutError) as execute:
        worker.process(queue, *SCOPE)
        assert worker.main([*args[:-1], "f" * 32, flag]) == 1
        assert worker.main([*args, flag]) == 0
        assert worker.process(queue, *SCOPE, retry=True)["state"] == "abandoned"
        assert queue.submit(*SCOPE)["state"] == "abandoned"
        execute.assert_called_once_with(SHA)
    other = (ISSUER, OWNER, "b" * 40)
    queue.submit(*other)
    assert queue.claim(*other)["state"] == "queued"
