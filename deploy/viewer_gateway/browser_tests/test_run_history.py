"""Run locally with Playwright and Chromium installed: python browser_tests/test_run_history.py.

All viewer API responses are synthetic; no account, service, or run is contacted.
"""
import os
import time
import unittest
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

UI = Path(__file__).resolve().parents[1] / "ui"


class RunHistoryTest(unittest.TestCase):
    def test_long_history_and_collapse(self):
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                executable_path=os.getenv("CHROMIUM_EXECUTABLE") or None
            )
            try:
                for width, height in ((1440, 800), (960, 700), (390, 844)):
                    with self.subTest(viewport=(width, height)):
                        page = browser.new_page(viewport={"width": width, "height": height})
                        try:
                            self.exercise(page, width)
                        finally:
                            page.close()
            finally:
                browser.close()

    def exercise(self, page, width):
        now = int(time.time() * 1000)
        runs = [
            {
                "name": f"run-{ticket}-{revision}",
                "ticket_id": ticket,
                "revision": revision,
                "state": "running" if (ticket, revision) == (30, 40) else "stopped",
                "updated_at": now - (40 - revision) * 1000,
                "charged_microdollars": 0,
                "model_calls": 1,
            }
            for ticket, last in ((30, 40), (31, 2), (32, 1))
            for revision in range(last, 0, -1)
        ]
        polls = 0
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))

        def route(request):
            nonlocal polls
            path = urlparse(request.request.url).path
            if path == "/api/auth/me":
                request.fulfill(json={"can_sign_in": True, "signed_in": True})
            elif path == "/ui/api/runs":
                polls += 1
                runs[0]["charged_microdollars"] = polls * 1000000
                request.fulfill(json={"runs": runs, "visibility": "shared"})
            elif path.startswith("/ui/api/runs/"):
                name, *tail = path.removeprefix("/ui/api/runs/").split("/")
                row = next(item for item in runs if item["name"] == name)
                if tail == ["events"]:
                    request.fulfill(json={"events": [], "last": 0})
                elif tail == ["usage"]:
                    request.fulfill(json={"totals": {}, "calls": []})
                else:
                    request.fulfill(json={"run": {**row, "ticket": row["ticket_id"]}})
            elif path in ("/ui", "/ui/"):
                request.fulfill(path=UI / "index.html")
            elif path == "/ui/profile-seal.js":
                request.fulfill(content_type="text/javascript", body="export function setScreenPlace() {}")
            elif path in ("/ui/ui.js", "/ui/place.js", "/ui/ui.css", "/ui/theme.js", "/ui/palettes.js"):
                request.fulfill(path=UI / path.rsplit("/", 1)[-1])
            else:
                request.fulfill(status=404, body="")

        page.route("**/*", route)
        page.goto("https://viewer.test/ui")
        rail = page.locator("#runs")
        head = rail.locator('[data-ticket="30"]')
        other = rail.locator('[data-ticket="31"]')
        old = rail.locator('[data-name="run-30-1"]')
        latest = rail.locator('[data-name="run-30-40"]')
        detail = page.locator(".rh-title h2")
        expect(detail).to_have_text("Ticket #30 · revision 40")
        if width < 700:
            # A phone shows the run or the library, never both: the library is one tap back, with the
            # mini-player for the run in hand pinned under it.
            expect(rail).to_be_hidden()
            page.get_by_role("button", name="Back to the list of runs").click()
            expect(page.locator("#run")).to_be_hidden()
            expect(page.locator("#mini")).to_contain_text("#30")
        expect(head).to_have_attribute("aria-expanded", "true")
        expect(latest).to_have_attribute("aria-current", "true")
        expect(rail.locator(".run-item")).to_have_count(40)
        self.assertTrue(rail.evaluate("(el) => el.scrollHeight > el.clientHeight"))
        self.assertLessEqual(rail.bounding_box()["height"], page.viewport_size["height"])
        if width >= 900:
            self.assertLessEqual(
                page.locator("#run").bounding_box()["height"], page.viewport_size["height"]
            )

        # Collapse with the keyboard: no network refresh or selection change is required.
        head.press("Enter")
        expect(head).to_have_attribute("aria-expanded", "false")
        expect(head).to_be_focused()
        expect(rail.locator(".run-item")).to_have_count(0)
        expect(detail).to_have_text("Ticket #30 · revision 40")
        self.assertEqual(polls, 1)

        # The regular list poll must not reopen a collapsed ticket.
        expect(head).to_contain_text("$2.00", timeout=15000)
        expect(head).to_have_attribute("aria-expanded", "false")
        expect(head).to_be_focused()

        other.click()
        expect(other).to_have_attribute("aria-expanded", "true")
        expect(head).to_have_attribute("aria-expanded", "false")
        expect(rail.locator(".run-item")).to_have_count(2)
        head.click()
        expect(head).to_have_attribute("aria-expanded", "true")
        expect(latest).to_have_attribute("aria-current", "true")

        # An old run must remain reachable without scrolling the desktop document.
        rail.evaluate("(el) => { el.scrollTop = el.scrollHeight; }")
        old.focus()
        before = rail.evaluate("(el) => el.scrollTop")
        self.assertGreater(before, 0)
        if width >= 900:
            self.assertEqual(page.evaluate("window.scrollY"), 0)
        expect(head).to_contain_text("$3.00", timeout=15000)
        expect(old).to_be_focused()
        self.assertAlmostEqual(rail.evaluate("(el) => el.scrollTop"), before, delta=2)
        old.click()
        expect(old).to_have_attribute("aria-current", "true")
        expect(detail).to_have_text("Ticket #30 · revision 1")
        self.assertEqual(errors, [])


if __name__ == "__main__":
    unittest.main()
