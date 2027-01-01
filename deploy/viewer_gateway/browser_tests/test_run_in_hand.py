"""A run whose worker has stopped is still in hand while its work is checked and delivered."""
import json
import os
import time
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright

UI = Path(__file__).resolve().parents[1] / "ui"


class RunInHandTest(unittest.TestCase):
    def test_a_stopped_worker_is_not_a_stopped_run(self):
        now = int(time.time() * 1000)
        base = {"ticket_id": 7, "ticket": 7, "state": "stopped", "updated_at": now - 60000,
                "expires_at": now + 600000, "model_calls": 0, "charged_microdollars": 0}
        runs = [
            {**base, "name": "checking", "revision": 5, "checking": 1},
            {**base, "name": "delivering", "revision": 4, "checking": 0, "delivery": "writing"},
            {**base, "name": "lapsed", "revision": 3, "checking": 1, "expires_at": now - 1000},
            {**base, "name": "ended", "revision": 2, "checking": 1, "outcome": "failed",
             "outcome_code": "validation_check_failed"},
            {**base, "name": "idle", "revision": 1, "checking": None},
        ]
        errors = []
        events = {"ended": [{"seq": 1, "at": now - 30000, "kind": "run.outcome",
                             "data": json.dumps({"outcome": "failed", "code": "validation_check_failed"})}]}

        def route(r):
            path = urlparse(r.request.url).path
            if path == "/api/auth/me":
                r.fulfill(json={"can_sign_in": True, "signed_in": True})
            elif path == "/ui/api/runs":
                r.fulfill(json={"runs": runs, "visibility": "shared"})
            elif path.endswith("/events"):
                found = events.get(path.split("/")[-2], [])
                after = int(parse_qs(urlparse(r.request.url).query).get("after", ["0"])[0])
                r.fulfill(json={"events": found[after:], "last": len(found)})
            elif path.endswith("/usage"):
                r.fulfill(json={"totals": {}, "calls": []})
            elif path.startswith("/ui/api/runs/"):
                run = next(x for x in runs if x["name"] == path.rsplit("/", 1)[-1])
                r.fulfill(json={"run": run, "validation": {"status": "unrecorded"}, "rounds": []})
            elif path in ("/ui", "/ui/"):
                r.fulfill(path=UI / "index.html")
            elif path == "/ui/profile-seal.js":
                r.fulfill(content_type="text/javascript", body="export function setScreenPlace() {}")
            elif path in ("/ui/ui.js", "/ui/place.js", "/ui/ui.css", "/ui/theme.js", "/ui/palettes.js"):
                r.fulfill(path=UI / path.rsplit("/", 1)[-1])
            else:
                r.fulfill(status=404, body="")

        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=os.getenv("CHROMIUM_EXECUTABLE") or None)
            try:
                page = browser.new_page(viewport={"width": 1440, "height": 850})
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.route("**/*", route)
                page.goto("https://viewer.test/ui")
                words = page.locator(".run-item .ri-verdict")
                expect(words).to_have_text(["Checking", "Delivering", "Stopped", "Failed", "Stopped"])
                expect(page.locator(".group-head .glyph.live")).to_have_count(1)
                # The open run's own heading says the same as its row.
                expect(page.locator("#run .pill").first).to_contain_text("Checking")
                # Once the outcome is recorded the run says how it ended.
                runs[0].update(checking=0, outcome="submitted", pr="https://github.com/montymi/sesh/pull/1")
                events["checking"] = [{"seq": 1, "at": now - 30000, "kind": "run.outcome",
                                       "data": json.dumps({"outcome": "submitted"})}]
                runs[1].update(outcome="failed", outcome_code="validation_check_failed")
                page.reload()
                expect(words).to_have_text(["Delivered", "Failed", "Stopped", "Failed", "Stopped"])
                expect(page.locator(".group-head .glyph.live")).to_have_count(0)
                # On the timeline a submitted run ends with a tick, and only a failed one with a cross.
                marks = page.locator(".tl text.x")
                expect(marks).to_contain_text(["✓"])
                expect(marks).to_have_class("x ok")
                page.locator('.run-item[data-name="ended"]').click()
                expect(marks).to_contain_text(["✕"])
                expect(marks).to_have_class("x")
            finally:
                browser.close()
        self.assertEqual(errors, [], json.dumps(errors))


if __name__ == "__main__":
    unittest.main()
