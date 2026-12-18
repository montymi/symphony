import json
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
import release  # noqa: E402


def run(name, status="completed", conclusion="success"):
    return {"name": name, "status": status, "conclusion": conclusion}


def test_checks_must_exist_finish_and_pass():
    assert release.checks_problem([]) == "no checks ran on it"
    assert "still running: b" in release.checks_problem([run("a"), run("b", "in_progress", None)])
    assert "did not pass: b (failure)" in release.checks_problem([run("a"), run("b", conclusion="failure")])
    assert release.checks_problem([run("a"), run("b", conclusion="skipped")]) is None


def test_an_open_run_or_a_held_lock_stops_a_release():
    idle = json.dumps({"open": [], "lock": []})
    assert release.busy_problem("noise\n" + idle + "\n") is None
    busy = json.dumps({"open": [{"ticket_id": 30, "revision": 9}], "lock": [{"ticket_id": 30, "revision": 9}]})
    assert "in flight (#30 rev 9)" in release.busy_problem(busy)
    held = json.dumps({"open": [], "lock": [{"ticket_id": 30, "revision": 9}]})
    assert "lock is held (#30 rev 9)" in release.busy_problem(held)


def test_an_unreadable_store_is_never_read_as_idle():
    assert "could not read" in release.busy_problem("")
    assert "could not read" in release.busy_problem("Error: not logged in")
