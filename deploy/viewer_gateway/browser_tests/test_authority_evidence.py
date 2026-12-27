"""Viewer evidence states using isolated API fixtures; no account or run is contacted."""
import copy
import os
import time
import unittest
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

UI = Path(__file__).resolve().parents[1] / "ui"


class AuthorityEvidenceTest(unittest.TestCase):
    def test_record_linkage_and_missing_evidence(self):
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                executable_path=os.getenv("CHROMIUM_EXECUTABLE") or None
            )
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
        now = int(time.time() * 1000)
        run = {"name": "fixture-run", "ticket_id": 30, "ticket": 30,
               "revision": 19, "state": "stopped", "updated_at": now}
        authority = {
            "version": 1, "status": "matched", "basis": "historical_records",
            "approval": {"status": "recorded", "ticketId": 30, "revision": 19,
                         "textHash": "sha256:" + "a" * 64, "method": "unrecorded"},
            "admission": {"status": "recorded", "evidenceDigest": "b" * 64,
                          "signatureProfile": "unrecorded"},
            "claim": {"status": "recorded", "id": 42, "run": "fixture-run",
                      "repo": "example/project", "base": "d" * 40},
            "scope": {"status": "matched", "hash": "e" * 64,
                      "files": 2, "newFiles": 1, "readMode": "repository"},
            "validation": {"status": "passed", "id": "f" * 64,
                           "head": "1" * 40, "tree": "2" * 40},
            "delivery": {"status": "submitted", "pr": "https://github.com/example/project/pull/1"},
        }
        meta = {"run": run, "authority": authority}
        errors, methods = [], []
        page.on("pageerror", lambda error: errors.append(str(error)))

        def route(request):
            methods.append(request.request.method)
            path = urlparse(request.request.url).path
            if path == "/api/auth/me":
                request.fulfill(json={"can_sign_in": True, "signed_in": True})
            elif path == "/ui/api/runs":
                request.fulfill(json={"runs": [run], "visibility": "per-initiator"})
            elif path == "/ui/api/runs/fixture-run":
                request.fulfill(json=copy.deepcopy(meta))
            elif path.endswith("/events"):
                request.fulfill(json={"events": [], "last": 0})
            elif path.endswith("/usage"):
                request.fulfill(json={"totals": {}, "calls": []})
            elif path in ("/ui", "/ui/"):
                request.fulfill(path=UI / "index.html")
            elif path == "/ui/profile-seal.js":
                request.fulfill(content_type="text/javascript", body="")  # authkit's file; not under test here
            elif path in ("/ui/ui.js", "/ui/ui.css", "/ui/theme.js", "/ui/palettes.js"):
                request.fulfill(path=UI / path.rsplit("/", 1)[-1])
            else:
                request.fulfill(status=404, body="")

        page.route("**/*", route)
        page.clock.install()
        page.goto("https://viewer.test/ui")
        panel = page.get_by_role("region", name="Approval and execution", exact=True)
        expect(panel).to_contain_text("Recorded scope matches")
        expect(panel.locator(".authority-stage")).to_have_count(6)
        expect(panel).to_contain_text("2 existing paths · 1 new path")
        expect(panel).to_contain_text("Approval ceremony and signature profile are not recorded")
        expect(panel).to_contain_text("do not establish current permission, merge, or deployment")
        panel.get_by_text("Exact references", exact=True).click()
        expect(panel.get_by_text("sha256:" + "a" * 64, exact=True)).to_be_visible()
        expect(panel.get_by_text("fixture-run", exact=True)).to_be_visible()
        expect(panel.get_by_role("link", name="Open recorded pull request")).to_have_attribute(
            "href", "https://github.com/example/project/pull/1"
        )
        self.assertLessEqual(panel.bounding_box()["width"], page.viewport_size["width"])

        # Polling must preserve disclosure state and retain the distinction between
        # source-record agreement and a fresh approval or deployment decision.
        meta["authority"] = {**authority, "status": "partial",
                             "delivery": {"status": "unrecorded"}}
        page.clock.fast_forward(8500)
        expect(panel).to_contain_text("Evidence incomplete")
        expect(panel.locator(".authority-binding")).to_have_attribute("open", "")
        expect(panel.get_by_role("link")).to_have_count(0)

        # Inconsistent records must never retain the preceding run's references
        # or a green chain. Likewise older servers can omit the new projection.
        meta["authority"] = {"status": "inconsistent"}
        page.clock.fast_forward(8500)
        expect(panel).to_contain_text("Records disagree")
        expect(panel.locator(".authority-stage")).to_have_count(0)
        expect(panel.locator("code")).to_have_count(0)
        del meta["authority"]
        page.clock.fast_forward(8500)
        expect(panel).to_contain_text("No continuity record")
        expect(panel.locator("code")).to_have_count(0)
        self.assertEqual(errors, [])
        self.assertEqual(set(methods), {"GET"})


if __name__ == "__main__":
    unittest.main()
