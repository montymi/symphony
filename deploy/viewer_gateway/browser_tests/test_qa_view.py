"""Browser coverage of the QA section's summary and theming; uses synthetic API data only."""
import json
import os
import time
import unittest
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

UI = Path(__file__).resolve().parents[1] / "ui"
THEME = {"palette": 2, "mode": "light", "font": 1, "radius": 14}


def receipt(now, n, status, outcome):
    return {"round": n, "at": now + 500 * n, "status": status, "id": str(n) * 64, "base": "a" * 40,
            "baseTree": "b" * 40, "head": "c" * 40, "tree": "d" * 40, "configHash": "e" * 64,
            "startedAt": now, "finishedAt": now + 500 * n, "cleanup": "stopped",
            "checks": [{"name": "unit", "on": "base", "outcome": "passed", "durationMs": 100},
                       {"name": "unit", "on": "candidate", "outcome": outcome, "durationMs": 2200},
                       {"name": "lint", "on": "candidate", "outcome": "passed" if outcome == "passed" else "not_run",
                        "durationMs": 400}]}


class QaViewTest(unittest.TestCase):
    def test_each_proven_row_is_a_met_requirement_and_a_refused_read_says_why(self):
        # Shaped like a real run: six rows, a test corrected after RED, and a token that may not read pull requests.
        now = int(time.time() * 1000) - 600000

        def of(n, status, base, candidate):
            r = receipt(now, n, status, "passed")
            r["checks"] = [{"name": "unit", "on": "base", "outcome": base, "durationMs": 1},
                           {"name": "unit", "on": "candidate", "outcome": candidate, "durationMs": 1}]
            return r

        final = of(9, "passed", "passed", "passed")
        contract = {"spec": "a" * 64, "graph": "b" * 64, "red": "3" * 64, "tests": "d" * 64, "green": final["id"],
                    "base": "f" * 40, "round": 3, "corrections": 1,
                    "cases": [{"id": f"B{n}", "source": 0, "test": 1, "check": "unit", "failed": True} for n in range(1, 7)]}
        quality = {"status": "unavailable", "reason": "github_refused", "matrix": {
            "repo": "example/shop", "textHash": "sha256:" + "f" * 64, "truncated": False, "hasCandidate": True,
            "contract": contract,
            "criteria": [{"id": i, "topics": [], "refs": []} for i in ["T", *(f"L{n}" for n in range(1, 11))]],
            "files": [{"path": "shop/refund.py", "test": False, "added": False, "blob": "1" * 40},
                      {"path": "tests/test_refund.py", "test": True, "added": True, "blob": "2" * 40}]}}
        rounds = [of(1, "failed", "passed", "failed"), of(2, "failed", "not_run", "failed"),
                  of(3, "failed", "not_run", "failed"), of(4, "incomplete", "not_run", "passed")]
        events = [{"seq": n, "at": now + n * 1000, "kind": "checks.finished", "data": json.dumps(d)} for n, d in enumerate([
            {"round": 1, "phase": "red", "passed": False, "red": "recorded"}, {"round": 2, "phase": "green", "passed": False},
            {"round": 3, "phase": "red", "passed": False, "red": "recorded"}, {"round": 4, "phase": "green", "passed": True}], 1)]
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=os.getenv("CHROMIUM_EXECUTABLE") or None)
            try:
                page = self.open(browser, None, quality=quality, rounds=rounds, events=events, validation=final)
                qa = page.locator("#quality")
                tile = qa.locator(".qa-tile", has_text="Requirements")
                expect(tile).to_contain_text("6 of 6 proven")
                expect(tile.locator(".qa-mark-pass")).to_have_count(6)
                expect(qa.locator(".qa-matrix summary")).to_have_text(
                    "6 of 6 acceptance criteria proven by their tests · 5 context lines for a person")
                qa.locator(".qa-matrix summary").click()
                row = qa.locator(".qa-matrix .qa-criterion", has_text="L10 ·")
                expect(row).to_contain_text("B6 · proven · failed on the old code, passed in the final checks")
                expect(row).to_contain_text("New test · tests/test_refund.py · created")
                expect(qa.locator(".qa-matrix .qa-criterion", has_text="L4 ·")).to_contain_text("Context · for a person to read")
                expect(qa).to_contain_text("The tests were corrected once")
                expect(qa).to_contain_text("Whether the test sets up a realistic case")
                # A failing test-only round is the point of that round; only round 2 was a real failure.
                expect(qa).to_contain_text("Round 1 · tests failed on the old code, as they must")
                expect(qa).to_contain_text("Round 4 · passed on the change; the old code was not run again")
                expect(qa.locator(".qa-round-fail")).to_have_count(1)
                expect(qa).to_contain_text("needs Pull requests: read")
                page.close()

                # Proof belongs to one candidate, and to each row on its own.
                contract["green"] = "0" * 64
                page = self.open(browser, None, quality=quality, rounds=rounds, events=events, validation=final)
                expect(page.locator("#quality .qa-tile", has_text="Requirements")).to_contain_text("0 of 6 proven")
                page.close()
                contract["green"] = final["id"]
                contract["cases"][2]["failed"] = False
                page = self.open(browser, None, quality=quality, rounds=rounds, events=events, validation=final)
                expect(page.locator("#quality .qa-tile", has_text="Requirements")).to_contain_text("5 of 6 proven")
                self.assertEqual(self.errors, [])
            finally:
                browser.close()

    def open(self, browser, theme, quality=None, rounds=None, events=None, validation=None):
        now = int(time.time() * 1000) - 600000
        row = {"name": "example-run", "ticket_id": 30, "revision": 15, "state": "stopped", "updated_at": now,
               "charged_microdollars": 100000, "model_calls": 2, "outcome": "submitted", "pr": 12}
        quality = quality or {"status": "matched", "at": now, "matrix": {
            "repo": "example/shop", "textHash": "sha256:" + "f" * 64, "truncated": False, "hasCandidate": True,
            "criteria": [{"id": "T", "topics": ["checkout"], "refs": [0]}, {"id": "L1", "topics": ["refunds"], "refs": [0, 1], "gate": "machine"},
                         {"id": "L2", "topics": ["audit"], "refs": []}],
            "files": [{"path": "shop/refund.py", "test": False, "added": False, "blob": "1" * 40},
                      {"path": "tests/test_refund.py", "test": True, "added": True, "blob": "2" * 40}]},
            "reviews": [
                {"id": 7, "reviewer": 1234, "state": "APPROVED", "at": now, "links": [
                    {"criterion": "L1", "spec": 1, "file": 0, "step": 1, "severity": "minor", "state": "resolved"}]},
                {"id": 8, "reviewer": 99, "state": "CHANGES_REQUESTED", "at": now, "links": [
                    {"criterion": "T", "spec": -1, "file": 0, "step": 1, "severity": "major", "state": "open"}]}]}

        scope_events = events or [
            {"seq": 1, "at": now, "kind": "scope.predicted", "data": json.dumps({
                "status": "available", "asOf": "c" * 40,
                "files": [{"path": "shop/refund.py", "ring": "named", "confidence": 0.3},
                          {"path": "shop/ledger.py", "ring": "named", "confidence": 0.2}],
                "admitted": {"count": 2, "predicted": 1, "unpredicted": ["tests/test_refund.py"]},
                "unadmitted": ["shop/ledger.py"]})},
            {"seq": 2, "at": now + 1000, "kind": "scope.compared", "data": json.dumps({
                "asOf": "c" * 40, "inside": 1, "outside": 1, "share": 0.5,
                "changed": [{"path": "shop/refund.py", "ring": "named"},
                            {"path": "tests/test_refund.py", "ring": "outside"}]})},
            {"seq": 3, "at": now + 2000, "kind": "model.response", "data": json.dumps({
                "call": 1, "latencyMs": 900, "content": "Here is my plan.",
                "toolCalls": [{"name": "request_scope", "paths": ["shop/ledger.py"], "reason": "the ledger must record it"},
                              {"name": "submit_plan", "plan": {
                    "files": ["shop/refund.py", "tests/test_refund.py"],
                    "steps": ["Write the failing refund test", "Send one receipt per order"]}}]})},
        ]

        def route(r):
            path = urlparse(r.request.url).path
            if path == "/api/auth/me":
                r.fulfill(json={"can_sign_in": True, "signed_in": True})
            elif path == "/ui/api/runs":
                r.fulfill(json={"runs": [row], "visibility": "shared"})
            elif path.endswith("/events"):
                seen = "after=0" in r.request.url or "after" not in r.request.url
                r.fulfill(json={"events": scope_events if seen else [], "last": 3})
            elif path.endswith("/usage"):
                r.fulfill(json={"totals": {"calls": 2, "charged": 100000}, "calls": []})
            elif path.startswith("/ui/api/runs/"):
                r.fulfill(json={"run": {**row, "ticket": 30}, "validation": validation or receipt(now, 3, "passed", "passed"),
                                "rounds": rounds or [receipt(now, 1, "failed", "failed"), receipt(now, 2, "passed", "passed")],
                                "quality": quality})
            elif path in ("/ui", "/ui/"):
                r.fulfill(path=UI / "index.html")
            elif path == "/ui/profile-seal.js":
                r.fulfill(content_type="text/javascript", body="export function setScreenPlace() {}")
            elif path in ("/ui/ui.js", "/ui/place.js", "/ui/ui.css", "/ui/theme.js", "/ui/palettes.js"):
                r.fulfill(path=UI / path.rsplit("/", 1)[-1])
            else:
                r.fulfill(status=404, body="")

        page = browser.new_page(viewport={"width": 1100, "height": 900})
        self.errors = []
        page.on("pageerror", lambda err: self.errors.append(str(err)))
        if theme:
            page.add_init_script("localStorage.setItem('symphony.theme.v1', %s)" % json.dumps(json.dumps(theme)))
        page.route("**/*", route)
        page.goto("https://viewer.test/ui")
        expect(page.locator("#quality .qa-head")).to_be_visible()
        return page

    def test_the_summary_restates_the_records_and_the_boxes_follow_the_theme(self):
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=os.getenv("CHROMIUM_EXECUTABLE") or None)
            try:
                page = self.open(browser, None)
                tiles = page.locator("#quality .qa-tile")
                expect(tiles).to_have_count(5)
                # One line of the approved text is tagged [machine]; it stands on the final checks, which passed.
                gates = page.locator("#quality .qa-tile", has_text="Gates")
                expect(gates).to_contain_text("1 machine · 0 person")
                expect(gates.locator(".qa-mark-pass")).to_have_count(1)
                expect(page.locator("#quality .qa-matrix")).to_contain_text("L1 · machine gate")
                expect(tiles.nth(0)).to_contain_text("Final checks")
                expect(tiles.nth(0)).to_contain_text("3 of 3")
                expect(tiles.nth(0).locator(".qa-mark-pass")).to_have_count(3)
                expect(tiles.nth(1)).to_contain_text("Rounds")
                expect(tiles.nth(1).locator(".qa-mark-fail")).to_have_count(1)
                expect(tiles.nth(1).locator(".qa-mark-pass")).to_have_count(1)
                expect(tiles.nth(2)).to_contain_text("1 of 3 linked")
                expect(tiles.nth(4)).to_contain_text("2 · 1 open")
                # The records the summary restates are still all there.
                quality = page.locator("#quality")
                expect(quality).to_contain_text("Recorded checks passed")
                expect(quality).to_contain_text("Round 1 · failed · unit on the candidate")
                expect(quality.locator(".qa-round-fail")).to_have_count(1)

                def look(target, selector, prop):
                    return target.evaluate(
                        "([s, p]) => getComputedStyle(document.querySelector(s))[p]", [selector, prop])

                plain = {s: (look(page, s, "borderRadius"), look(page, s, "backgroundColor"))
                         for s in ("#quality", "#authority", ".qa-tile", "#quality details")}
                self.assertEqual({r for r, _ in plain.values()}, {"4px"})
                heading = look(page, "#quality h3", "fontFamily")
                # Ariadne's prediction reads as a prediction, and an edit outside it as recorded, not refused.
                feed = page.locator("ol.events")
                expect(feed).to_contain_text("2 files predicted · 1 of 2 admitted files among them · a prediction, not a limit")
                expect(feed).to_contain_text("1 changed files inside the prediction · 1 outside · nothing was refused for it")
                feed.get_by_role("button", name="Show details: scope compared").click()
                expect(page.locator("body")).to_contain_text("Outside: test_refund.py")
                # One sentence says where the run is, over the six steps of the work.
                expect(page.locator("#now strong")).not_to_be_empty()
                expect(page.locator("#phases li")).to_have_count(6)
                # The agent's plan lists its files against Ariadne's prediction, and its steps in order.
                feed.locator("li", has_text="submit_plan").first.get_by_role("button").first.click()
                plan = page.locator(".tc-plan", has=page.locator(".tc-steps")).first  # drawn in the feed and in the open detail
                expect(plan.locator(".tc-files li").nth(0)).to_contain_text("Ariadne predicted it (named)")
                expect(plan.locator(".tc-files li").nth(1)).to_contain_text("not in Ariadne's prediction")
                expect(plan.locator(".tc-steps li")).to_have_count(2)
                # A scope request comes with the one Sesh sentence that would grant it.
                amend = page.locator(".tc-amend code").first
                expect(amend).to_contain_text("edit ticket #")
                expect(amend).to_contain_text("shop/ledger.py")
                self.assertEqual(self.errors, [])
                page.close()

                themed = self.open(browser, THEME)
                for selector, (_, colour) in plain.items():
                    self.assertEqual(look(themed, selector, "borderRadius"), "14px", selector)
                    self.assertNotEqual(look(themed, selector, "backgroundColor"), colour, selector)
                self.assertNotEqual(look(themed, "#quality h3", "fontFamily"), heading)
                self.assertTrue(look(themed, "#quality h3", "fontFamily").startswith("Inter"))
                self.assertEqual(self.errors, [])
                themed.close()
            finally:
                browser.close()


if __name__ == "__main__":
    unittest.main()
