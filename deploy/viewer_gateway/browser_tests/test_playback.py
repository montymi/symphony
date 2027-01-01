"""Browser coverage of read-only execution playback; uses synthetic API data only."""
import json
import os
import time
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright

UI = Path(__file__).resolve().parents[1] / "ui"


class PlaybackTest(unittest.TestCase):
    def test_playback_and_live_polling(self):
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=os.getenv("CHROMIUM_EXECUTABLE") or None)
            try:
                for width, height in ((1440, 800), (390, 844)):
                    with self.subTest(viewport=(width, height)):
                        page = browser.new_page(viewport={"width": width, "height": height})
                        try:
                            self.exercise(page)
                        finally:
                            page.close()
            finally:
                browser.close()

    def exercise(self, page):
        def reopen(name="example-run"):
            # A page still loading shows no list either, so wait for its runs before looking.
            page.locator(".run-item").first.wait_for(state="attached")
            # On a phone the list of runs is one tap back from the run.
            if not page.locator("#runs").is_visible():
                page.get_by_role("button", name="Back to the list of runs").click()
            page.locator(f'.run-item[data-name="{name}"]').click()

        now = int(time.time() * 1000) - 20000
        rows = [
            {"name": "example-run", "ticket_id": 30, "revision": 15, "state": "running",
             "updated_at": now, "charged_microdollars": 100000, "model_calls": 2},
            {"name": "old-run", "ticket_id": 30, "revision": 14, "state": "stopped",
             "updated_at": now - 100000, "charged_microdollars": 0, "model_calls": 0},
        ]

        def event(seq, at, kind, data):
            return {"seq": seq, "at": at, "kind": kind, "data": json.dumps(data)}

        events = [
            event(1, now, "model.request", {"call": 1, "messages": 1, "new": [{"role": "user", "preview": "Implement ticket"}]}),
            event(2, now + 5000, "repo.read", {"path": "app.py"}),
            event(3, now + 5000, "model.response", {"call": 1, "latencyMs": 5000, "content": "First test proposal",
                   "toolCalls": [{"name": "propose_new_file", "path": "tests/test_boundary.py"},
                                 {"name": "propose_edit", "path": "tests/PRIVATE NOTE"}]}),
            event(4, now + 10000, "model.response", {"call": 2, "latencyMs": 2000, "content": "Check the edge cases"}),
            event(5, now + 20000, "model.error", {"stage": "validation"}),
            event(6, None, "repo.error", {"path": "unknown-time"}),
        ]
        quality = {}
        writes = []
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))

        def route(r):
            if r.request.method != "GET":
                writes.append((r.request.method, r.request.url))
                r.fulfill(status=405, body="")
                return
            url = urlparse(r.request.url)
            path = url.path
            if path == "/api/auth/me":
                r.fulfill(json={"can_sign_in": True, "signed_in": True})
            elif path == "/ui/api/runs":
                r.fulfill(json={"runs": rows, "visibility": "shared"})
            elif path.startswith("/ui/api/runs/"):
                name, *tail = path.removeprefix("/ui/api/runs/").split("/")
                row = next(row for row in rows if row["name"] == name)
                if tail == ["events"]:
                    after = int(parse_qs(url.query).get("after", ["0"])[0])
                    history = events if name == "example-run" else []
                    subset = [e for e in history if e["seq"] > after]
                    r.fulfill(json={"events": subset, "last": subset[-1]["seq"] if subset else after})
                elif tail == ["usage"]:
                    r.fulfill(json={"totals": {"calls": 2, "charged": 100000}, "calls": []})
                else:
                    evidence = {"status": "unrecorded"} if name == "example-run" else {
                        "status": "failed", "id": "1" * 64, "base": "a" * 40, "baseTree": "b" * 40,
                        "head": "c" * 40, "tree": "d" * 40, "configHash": "e" * 64,
                        "startedAt": now, "finishedAt": now + 1000, "cleanup": "stopped",
                        "checks": [{"name": "unit", "on": "base", "outcome": "failed", "durationMs": 1000},
                                   {"name": "unit", "on": "candidate", "outcome": "not_run", "durationMs": 0}]}
                    def round_(n, status, outcome):
                        return {"round": n, "at": now + 500 * n, "status": status, "id": str(n) * 64, "base": "a" * 40,
                                "baseTree": "b" * 40, "head": "c" * 40, "tree": "d" * 40, "configHash": "e" * 64,
                                "startedAt": now, "finishedAt": now + 500 * n, "cleanup": "stopped",
                                "checks": [{"name": "unit", "on": "base", "outcome": "passed", "durationMs": 100},
                                           {"name": "unit", "on": "candidate", "outcome": outcome, "durationMs": 200}]}
                    rounds = [round_(1, "failed", "failed"), round_(2, "passed", "passed")] if name == "example-run" else []
                    if quality:
                        evidence = round_(1, "passed", "passed")
                    r.fulfill(json={"run": {**row, "ticket": row["ticket_id"]}, "validation": evidence,
                                    "rounds": rounds, "quality": quality})
            elif path in ("/ui", "/ui/"):
                r.fulfill(path=UI / "index.html")
            elif path == "/ui/profile-seal.js":
                r.fulfill(content_type="text/javascript", body="export function setScreenPlace() {}")
            elif path in ("/ui/ui.js", "/ui/place.js", "/ui/ui.css", "/ui/theme.js", "/ui/palettes.js"):
                r.fulfill(path=UI / path.rsplit("/", 1)[-1])
            else:
                r.fulfill(status=404, body="")

        page.route("**/*", route)
        page.goto("https://viewer.test/ui")
        slider = page.locator("#pb-slider")
        status = page.locator("#pb-status")
        feed = page.locator("ol.events")
        inspector = page.locator("#inspector")
        play = page.locator("#pb-play")
        selected = feed.locator(".ev.sel")
        expect(status).to_have_text("Live")
        qa = page.locator("#quality")
        expect(qa).to_contain_text("No validation receipt")
        expect(qa).to_contain_text("No final validation receipt is recorded for this run")
        expect(qa).to_contain_text("Round 1 · failed · unit on the candidate")
        expect(qa).to_contain_text("Round 2 · passed")
        expect(qa).to_contain_text("tests/test_boundary.py")
        expect(qa).not_to_contain_text("PRIVATE NOTE")
        expect(qa).to_contain_text("Functional parity and edge-case coverage remain unverified")
        expect(qa).to_contain_text("No independent reviewer findings")
        expect(feed.locator(".ev").first).to_have_attribute("data-seq", "6")
        expect(feed.locator('[data-seq="6"]')).to_contain_text("Unknown time")
        expect(slider).to_have_attribute("max", "20000")

        slider.press("Home")
        expect(status).to_have_text("Viewing recorded history")
        expect(feed).to_have_class("events hide-reads analysis")
        expect(feed.locator(".ev").first).to_have_attribute("data-seq", "1")
        expect(selected).to_have_attribute("data-seq", "1")
        expect(inspector).to_contain_text("Implement ticket")
        slider.press("ArrowRight")
        expect(selected).to_have_attribute("data-seq", "3")
        page.locator("#pb-prev").click()
        expect(selected).to_have_attribute("data-seq", "2")  # duplicate timestamp, hidden read remains inspectable
        expect(selected).to_be_visible()
        page.locator("#pb-next").click()
        expect(selected).to_have_attribute("data-seq", "3")
        slider.press("End")
        expect(selected).to_have_attribute("data-seq", "5")
        slider.press("Home")
        expect(selected).to_have_attribute("data-seq", "1")

        # Live polling adds a new event without resetting an analysis cursor.
        events.append(event(7, now + 24000, "model.request", {"call": 3, "messages": 2}))
        expect(feed.locator('[data-seq="7"]')).to_have_count(1, timeout=8000)
        expect(selected).to_have_attribute("data-seq", "1")
        expect(slider).to_have_attribute("max", "24000")
        expect(slider).to_have_value("0")

        # Play/pause, then fast playback through recorded timestamps, with no inference.
        page.locator("#pb-speed").select_option("1")
        play.click()
        expect(play).to_have_text("Ⅱ Pause")
        play.click()
        expect(play).to_have_text("▶ Play")
        page.locator("#pb-speed").select_option("64")
        page.locator("#replay-run").click()
        expect(play).to_have_text("▶ Play", timeout=5000)
        expect(slider).to_have_value("24000")
        expect(selected).to_have_attribute("data-seq", "7")
        page.locator("#pb-live").click()
        expect(status).to_have_text("Live")
        expect(feed.locator(".ev").first).to_have_attribute("data-seq", "7")
        expect(inspector).to_be_hidden()

        events.append(event(8, now + 25000, "checkpoint.reused", {"sourceRun": "previous-run", "id": "a" * 64}))
        expect(feed.locator('[data-seq="8"]')).to_contain_text("fresh validation required", timeout=8000)

        # A live start is progress only. A round terminal event without a receipt cannot be presented as a pass.
        qa.locator(".qa-round").first.locator("summary").click()
        events.extend([
            event(9, now + 26000, "context.read", {"verb": "query", "name": "Ticket", "bytes": 73}),
            event(10, now + 27000, "checks.started", {"round": 3}),
        ])
        expect(qa).to_contain_text("Round 3 · awaiting results", timeout=8000)
        expect(qa.locator(".qa-round").first).to_have_attribute("open", "")
        expect(feed.locator('[data-seq="9"]')).to_contain_text("Ariadne · query · Ticket · 73 bytes")
        events.append(event(11, now + 28000, "checks.finished", {"round": 3, "passed": True}))
        expect(qa).to_contain_text("No validation receipt", timeout=8000)
        expect(qa).not_to_contain_text("Recorded checks passed")
        events.extend([
            event(12, now + 29000, "checks.started", {"round": 4}),
            event(13, now + 30000, "run.outcome", {"outcome": "failed", "code": "validation_failed", "detail": "verify_base"}),
        ])
        expect(qa).to_contain_text("verifying the pinned baseline (verify_base)", timeout=8000)
        expect(qa).not_to_contain_text("awaiting results")

        # A resumed proposal can come from a different run than the original RED.
        source, red_source = "sesh-" + "a" * 64, "sesh-" + "b" * 64
        resume = {"sourceRun": source, "inherited": 3, "dropped": 0}
        events[:] = [event(1, now, "proposal.resumed", resume)]
        reopen()
        expect(feed).to_contain_text("resumed proposals")
        expect(feed).not_to_contain_text("GREEN")
        events[:] = [event(1, now, "proposal.resumed", {**resume, "phase": "red"})]
        reopen()
        expect(feed).to_contain_text("RED phase")
        expect(qa).to_contain_text("Resumed refinement from " + source[:19])
        expect(qa).not_to_contain_text("Carried RED")
        events[:] = [event(1, now, "proposal.resumed", {**resume, "phase": "red", "implementationWithheld": True})]
        reopen()
        expect(feed).to_contain_text("Implementation withheld until RED is verified")
        events[:] = [event(1, now, "proposal.resumed",
                          {**resume, "phase": "green", "redRun": "example-run", "redRound": 1})]
        reopen()
        expect(qa).to_contain_text("RED verified in this run, round 1")
        expect(qa).not_to_contain_text("Carried RED")
        events[:] = [event(1, now, "proposal.resumed",
                          {**resume, "phase": "green", "redRun": red_source, "redRound": 4})]
        reopen()
        expect(feed).to_contain_text("fresh GREEN validation required")
        expect(qa).to_contain_text("Carried RED from round 4 of " + red_source[:19])
        expect(qa).to_contain_text("No validation receipt")
        expect(qa).not_to_contain_text("Recorded checks passed")

        # Opening a different run clears the old cursor/timers and disables seeking.
        reopen("old-run")
        expect(status).to_have_text("Waiting for events")
        expect(slider).to_be_disabled()
        expect(qa).to_contain_text("Recorded checks failed")
        expect(qa).to_contain_text("Baseline")
        expect(qa).to_contain_text("Not run")
        expect(qa).not_to_contain_text("tests/test_boundary.py")
        qa.locator("summary").click()
        expect(qa).to_contain_text("c" * 40)
        expect(qa).to_contain_text("Current PR head and policy not verified")
        link = {"criterion": "L1", "file": 0, "spec": 1, "step": 1, "severity": "high", "state": "open"}
        quality.update({
            "status": "matched", "at": now, "conflict": True,
            "reviews": [{"id": 9, "reviewer": 44, "state": "APPROVED", "at": now, "links": []},
                        {"id": 10, "reviewer": 45, "state": "CHANGES_REQUESTED", "at": now,
                         "links": [link, {**link, "criterion": "edge-empty", "state": "skipped"},
                                   {**link, "criterion": "inferred-recovery", "state": "blocked"}]}],
            "matrix": {"repo": "example/project", "textHash": "sha256:" + "f" * 64,
                       "contract": {"spec": "a" * 64, "graph": "b" * 64, "red": "c" * 64,
                                    "tests": "d" * 64, "green": "e" * 64, "base": "f" * 40,
                                    "pr": 7, "head": "a" * 40, "round": 1, "check": "unit",
                                    "cases": [{"id": "B1", "source": 0, "test": 1, "failed": True}]},
                       "criteria": [{"id": "T", "topics": [], "refs": []},
                                    {"id": "L1", "topics": ["validation"], "refs": [0]}],
                       "files": [{"path": "edit.py", "test": False, "added": False, "blob": "e" * 40},
                                 {"path": "test_edit.py", "test": True, "added": True, "blob": "b" * 40}],
                       "hasCandidate": True, "truncated": False},
        })
        reopen("old-run")
        for label in ["PRD → Design spec → Technical contract", "B1 · L5 · failure observed",
                      "edit.py → test_edit.py", "Conflicting review evidence", "0 of 1 acceptance criteria proven by their tests · 2 context lines", "L1 · validation",
                      "Proposed edge case · empty", "Inferred requirement · recovery", "high · skipped", "high · blocked",
                      "Review #10 · GitHub user #45", "Candidate suite · unit · passed", "No owner decision"]:
            expect(qa).to_contain_text(label)
        qa.locator(".qa-files summary").click()
        expect(qa.locator(".qa-files")).to_contain_text("New test · test_edit.py · created")
        self.assertTrue(qa.evaluate("node => node.scrollWidth <= node.clientWidth + 1"))
        # A GREEN receipt must match this run, even if the test-only round was inherited.
        expect(qa).not_to_contain_text("The final suite passed with the same tests.")
        quality["matrix"]["contract"].update(redRun=red_source, round=4, green="1" * 64)
        reopen("old-run")
        expect(qa).to_contain_text("1 of 1 acceptance criteria proven")
        expect(qa).to_contain_text("Carried RED from round 4 of " + red_source[:19])
        expect(qa).to_contain_text("The final suite passed with the same tests.")
        qa.get_by_text("Contract and evidence identifiers").click()
        expect(qa.locator(".qa-contract")).to_contain_text(red_source)
        self.assertTrue(qa.evaluate("node => node.scrollWidth <= node.clientWidth + 1"))
        # A superseded receipt remains visible, with no green overall badge or findings.
        quality["status"] = "stale"
        reopen("old-run")
        expect(qa).to_contain_text("PR changed · fresh validation required")
        expect(qa).to_contain_text("Historical checks only")
        expect(qa).not_to_contain_text("Recorded checks passed")
        expect(qa).not_to_contain_text("GitHub user #45")
        quality["status"] = "delivery_unconfirmed"
        rows[1].update(outcome="failed", outcome_code="delivery_github_refused", outcome_detail="write_commit_invalid")
        # Reload the list as well as the run so the delivery outcome is current.
        page.reload()
        reopen("old-run")
        expect(qa).to_contain_text("Checks passed · delivery pending verification")
        expect(qa).to_contain_text("GitHub refused a request · write commit invalid")
        expect(qa).not_to_contain_text("Recorded checks passed")
        self.assertEqual(writes, [])
        self.assertEqual(errors, [])


if __name__ == "__main__":
    unittest.main()
