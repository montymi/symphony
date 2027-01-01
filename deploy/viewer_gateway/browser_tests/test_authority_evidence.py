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
    def test_record_linkage_reports_and_missing_evidence(self):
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
                request.fulfill(content_type="text/javascript", body="export function setScreenPlace() {}")
            elif path in ("/ui/ui.js", "/ui/place.js", "/ui/ui.css", "/ui/theme.js", "/ui/palettes.js"):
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

        # A Sesh owner-ready report has its own approval and delivery evidence.
        # It must not be presented as a Hades-backed code-writing run.
        report = copy.deepcopy(authority)
        report["status"] = "reported"
        report["approval"].update(method="sesh_owner_ready", evidenceDigest="3" * 64)
        report["approval"]["subject"] = "PRIVATE_OWNER_NOT_FOR_DISPLAY"
        report["admission"] = {"status": "not_required", "reason": "sesh_owner_ready_report"}
        report["scope"].update(status="recorded", effect="report", files=1, newFiles=0)
        report["validation"] = {"status": "not_required", "reason": "read_only_report"}
        report["delivery"] = {"kind": "report", "status": "accepted", "updatedAt": now,
                              "text": "PRIVATE_REPORT_NOT_FOR_DISPLAY"}
        meta["authority"] = report
        page.clock.fast_forward(8500)
        expect(panel).to_contain_text("Report delivery recorded")
        expect(panel).not_to_contain_text("Recorded scope matches")
        expect(panel.locator(".authority-stage")).to_have_count(6)
        expect(panel).to_contain_text("Sesh owner-ready approval")
        expect(panel).to_contain_text("Hades admission")
        expect(panel).to_contain_text("no Hades admission was required")
        expect(panel).to_contain_text("Not required")
        expect(panel).to_contain_text("Report accepted by Sesh")
        expect(panel).to_contain_text("Read-only research does not create or validate a code candidate")
        expect(panel).to_contain_text("Sesh approval context digest")
        expect(panel).not_to_contain_text("Admission context digest")
        expect(panel.get_by_text("3" * 64, exact=True)).to_be_visible()
        expect(panel).not_to_contain_text("PRIVATE_OWNER_NOT_FOR_DISPLAY")
        expect(panel).not_to_contain_text("PRIVATE_REPORT_NOT_FOR_DISPLAY")
        expect(panel.get_by_role("link")).to_have_count(0)
        self.assertLessEqual(panel.bounding_box()["width"], page.viewport_size["width"])

        meta["authority"] = {**report, "status": "partial",
                             "delivery": {"kind": "report", "status": "pending"}}
        page.clock.fast_forward(8500)
        expect(panel).to_contain_text("Report pending")
        expect(panel).to_contain_text("Sesh acceptance is still unconfirmed")
        expect(panel).not_to_contain_text("Report accepted by Sesh")
        expect(panel).not_to_contain_text("Its report is on the ticket")

        meta["authority"] = {**report, "status": "partial",
                             "delivery": {"kind": "report", "status": "refused"}}
        page.clock.fast_forward(8500)
        expect(panel).to_contain_text("Report refused")
        expect(panel).to_contain_text("Sesh did not accept the saved report")
        expect(panel).not_to_contain_text("Report accepted by Sesh")
        expect(panel.locator(".authority-stage").last.locator(".bad")).to_have_text("Report refused")

        # A retained report delivery is still a report when its old preclaim
        # is missing. Its absent approval and scope must remain unknown.
        missing_preclaim = copy.deepcopy(report)
        missing_preclaim.update(status="partial", approval={"status": "unrecorded"},
                                admission={"status": "unrecorded"}, scope={"status": "unrecorded"})
        meta["authority"] = missing_preclaim
        page.clock.fast_forward(8500)
        expect(panel).to_contain_text("Evidence incomplete")
        expect(panel).to_contain_text("Report accepted by Sesh")
        expect(panel).to_contain_text("The controller recorded Sesh accepting this report")
        expect(panel).to_contain_text("Read-only research does not create or validate a code candidate")
        expect(panel).not_to_contain_text("Delivery is not recorded as submitted")
        expect(panel).not_to_contain_text("Sesh owner-ready approval")
        expect(panel).not_to_contain_text("No Hades admission was required")

        # Historical Hades-backed reports keep their original admission context.
        legacy_report = copy.deepcopy(report)
        legacy_report["approval"] = authority["approval"]
        legacy_report["admission"] = authority["admission"]
        meta["authority"] = legacy_report
        page.clock.fast_forward(8500)
        expect(panel).to_contain_text("Report delivery recorded")
        expect(panel).to_contain_text("The controller retained the admission context digest")
        expect(panel).to_contain_text("Approval ceremony and signature profile are not recorded")
        expect(panel).not_to_contain_text("No Hades admission was required")
        expect(panel).not_to_contain_text("Sesh owner-ready approval")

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
