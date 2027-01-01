"""A controller trace arrives in batches. No production accounts or network are used."""
import json
import os
import re
import time
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright

UI = Path(__file__).resolve().parents[1] / "ui"


class LiveChecksTest(unittest.TestCase):
    def test_live_checks_and_replay(self):
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=os.getenv("CHROMIUM_EXECUTABLE") or None)
            try:
                for width in (1440, 390):
                    with self.subTest(width=width):
                        page = browser.new_page(viewport={"width": width, "height": 850})
                        try:
                            self.exercise(page)
                        finally:
                            page.close()
            finally:
                browser.close()

    def exercise(self, page):
        start = int(time.time() * 1000) - 3000
        run = {"name": "fixture", "ticket_id": 132, "ticket": 132,
               "revision": 2, "state": "running", "updated_at": start}
        events, errors, methods = [], [], []
        page.on("pageerror", lambda error: errors.append(str(error)))

        def event(kind, **data):
            seq = len(events) + 1
            events.append({"seq": seq, "at": start + seq * 1000, "kind": kind,
                           "data": json.dumps(data)})

        def progress(stage, phase="red", round=1, **fields):
            event("checks.progress", stage=stage, total=2, phase=phase, round=round, **fields)

        def route(r):
            methods.append(r.request.method)
            url = urlparse(r.request.url)
            path = url.path
            if path == "/api/auth/me":
                r.fulfill(json={"can_sign_in": True, "signed_in": True})
            elif path == "/ui/api/runs":
                r.fulfill(json={"runs": [run], "visibility": "shared"})
            elif path == "/ui/api/runs/fixture":
                r.fulfill(json={"run": run, "validation": {"status": "unrecorded"}, "rounds": []})
            elif path == "/ui/api/runs/fixture/events":
                after = int(parse_qs(url.query)["after"][0])
                r.fulfill(json={"events": events[after:], "last": len(events)})
            elif path.endswith("/usage"):
                r.fulfill(json={"totals": {}, "calls": []})
            elif path in ("/ui", "/ui/"):
                r.fulfill(path=UI / "index.html")
            elif path == "/ui/profile-seal.js":
                r.fulfill(content_type="text/javascript", body="export function setScreenPlace() {}")
            elif path in ("/ui/ui.js", "/ui/place.js", "/ui/ui.css", "/ui/theme.js", "/ui/palettes.js"):
                r.fulfill(path=UI / path.rsplit("/", 1)[-1])
            else:
                r.fulfill(status=404, body="")

        def poll():
            page.clock.fast_forward(8500)
            expect(page.locator(f'ol.events [data-seq="{len(events)}"]')).to_have_count(1)

        def fits():
            self.assertTrue(panel.evaluate(
                "e => e.scrollWidth <= e.clientWidth + 1 && e.getBoundingClientRect().right <= innerWidth + 1"
            ))

        base = {"on": "base", "index": 1, "check": "py-test-backend"}
        candidate = {**base, "on": "candidate", "index": 2}
        event("checks.started", round=1)
        progress("provisioning")
        progress("check", **base, outcome="running", durationMs=67000)
        page.route("**/*", route)
        page.clock.install()
        page.goto("https://viewer.test/ui")
        panel = page.locator("#live-checks")
        rows = panel.get_by_role("listitem")
        status = panel.get_by_role("status")
        bar = panel.get_by_role("progressbar")
        expect(page.locator("#pb-status")).to_have_text("Live")
        expect(panel).to_be_visible()
        expect(status).to_contain_text("Round 1")
        expect(status).to_contain_text("Running")
        expect(bar).to_have_js_property("value", 0)
        expect(panel).to_contain_text("Baseline")
        expect(panel).to_contain_text("py-test-backend")
        expect(panel).to_contain_text("1 of 2")
        elapsed = panel.locator(".check-elapsed")
        expect(elapsed).to_have_text(re.compile(r"1m \d\ds"))
        before = elapsed.inner_text()
        page.clock.fast_forward(1500)
        expect(elapsed).not_to_have_text(before)

        # The second snapshot must replace the running row, without showing
        # free-form diagnostic strings in the shared event feed or progress UI.
        progress("check", **base, outcome="passed", durationMs=68000)
        progress("candidate")
        progress("check", **candidate, outcome="running", durationMs=0)
        progress("check", **candidate, outcome="running", durationMs=1000,
                 stats={"tests": 12, "failed": 2, "skipped": 1, "errors": "PRIVATE-FIXTURE"},
                 specs=["B1", "PRIVATE-FIXTURE"], output="<img src=x>PRIVATE-FIXTURE")
        poll()
        expect(panel).to_contain_text("2 of 2")
        expect(status).to_contain_text("Running")
        expect(bar).to_have_js_property("value", 1)
        expect(rows).to_have_count(2)
        expect(rows.first).to_contain_text("Baseline")
        expect(rows.first).to_contain_text("Passed")
        expect(rows.last).to_contain_text("Candidate")
        expect(rows.last).to_contain_text("12 tests")
        expect(rows.last).to_contain_text("2 failed")
        expect(rows.last).to_contain_text("1 skipped")
        fits()
        page.locator("ol.events button").filter(has_text="12 tests").click()
        expect(page.locator("#inspector")).to_contain_text("12 tests")
        expect(page.locator("#run")).not_to_contain_text("PRIVATE-FIXTURE")
        page.locator("#pb-live").click()

        # Regression failures alone do not authorize implementation. The controller
        # decides which expected assertions were reproduced on the candidate.
        panel.locator("details > summary").click()
        progress("check", **candidate, outcome="failed", durationMs=24000, specs=["B1"])
        progress("cleanup")
        event("checks.finished", round=1, phase="red", passed=False, on="candidate",
              check="py-test-backend", outcome="failed", red="missing", matched=["B1"], missing=["B8"])
        poll()
        expect(status).to_contain_text("RED missing")
        expect(panel).not_to_contain_text("Implementation unlocked")
        expect(panel).to_contain_text("B8")
        expect(panel.locator("details")).not_to_have_attribute("open", "")
        panel.locator("details > summary").click()
        expect(rows.last).to_contain_text("Failed")

        event("checks.started", round=2)
        progress("check", round=2, **base, outcome="passed", durationMs=3000)
        progress("check", round=2, **candidate, outcome="failed", durationMs=6000, specs=["B1", "B8"])
        progress("cleanup", round=2)
        event("checks.finished", round=2, phase="red", passed=False, on="candidate",
              check="py-test-backend", outcome="failed", red="recorded", matched=["B1", "B8"], missing=[])
        poll()
        expect(panel).to_contain_text("Round 2")
        expect(status).to_contain_text("RED recorded")
        expect(panel).to_contain_text("Implementation unlocked")
        expect(panel).not_to_contain_text("RED missing")
        expect(panel).to_contain_text("B8")
        expect(page.locator("#quality")).to_contain_text("No validation receipt")
        fits()

        event("checks.started", round=3)
        progress("check", phase="green", round=3, **base, outcome="timeout", durationMs=60000)
        progress("cleanup", phase="green", round=3)
        event("checks.finished", round=3, phase="green", passed=False, on="base",
              check="py-test-backend", outcome="timeout")
        poll()
        expect(status).to_contain_text("Timed out")
        expect(panel).not_to_contain_text("Candidate")

        # An edited behavior is first shown working on today's code.
        event("checks.started", round=4)
        progress("check", phase="before", round=4, **base, outcome="passed", durationMs=3000)
        poll()
        expect(status).to_contain_text("Round 4 · BEFORE")
        progress("check", phase="before", round=4, **candidate, outcome="passed", durationMs=3000)
        progress("complete", phase="before", round=4)
        event("checks.finished", round=4, phase="before", passed=True, before="recorded")
        poll()
        expect(status).to_contain_text("BEFORE recorded")
        expect(panel).to_contain_text("Tests of the change next")
        expect(panel).not_to_contain_text("Implementation unlocked")

        # Seek to the first running check. A later poll during replay must not
        # reveal future failed scenarios until the viewer returns to live.
        slider = page.locator("#pb-slider")
        slider.press("Home")
        expect(panel).to_be_hidden()
        page.locator("#pb-next").click()
        expect(status).to_contain_text("Starting sandbox")
        page.locator("#pb-next").click()
        expect(panel).to_contain_text("Baseline")
        expect(panel).not_to_contain_text("Candidate")
        expect(panel).not_to_contain_text("RED recorded")
        run["state"] = "stopped"
        progress("check", phase="delivery", round=0, **base, outcome="passed", durationMs=2000)
        progress("check", phase="delivery", round=0, **candidate, outcome="running", durationMs=0)
        poll()
        expect(panel).not_to_contain_text("Final validation")
        page.locator("#pb-live").click()
        expect(status).to_contain_text("Final validation")
        expect(status).to_contain_text("Running")
        expect(panel).to_contain_text("Candidate")
        expect(panel).not_to_contain_text("B8")
        progress("check", phase="delivery", round=0, **candidate, outcome="passed", durationMs=8000)
        progress("complete", phase="delivery", round=0)
        poll()
        expect(status).to_contain_text(re.compile(r"(Awaiting|No) receipt"))
        expect(bar).to_have_js_property("value", 2)
        expect(page.locator("#quality")).not_to_contain_text("Recorded checks passed")
        fits()
        self.assertEqual(set(methods), {"GET"})
        self.assertEqual(errors, [])


if __name__ == "__main__":
    unittest.main()
