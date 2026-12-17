"""The gateway's contract, with no network: a fake sign-in source, a fake controller."""
import hashlib
import time

import httpx
import pytest
from authkit import AppConfig
from fastapi.testclient import TestClient

import app as gateway

TOKEN = "a" * 64
OWNER = "399475141119107001"
RUN = "sesh-" + "b" * 64


def cfg() -> AppConfig:
    prov = type("P", (), {"issuer": "https://styx.example", "authorization_endpoint": "https://styx.example/a",
                          "token_endpoint": "https://styx.example/t", "jwks_uri": "https://styx.example/j"})()
    return AppConfig(app="symphony", provider=prov, client_id="c", client_secret="", token_auth="none",
                     redirect_uri="https://symphony.example/api/auth/callback", project_id="p", org_id="o",
                     state_secret=bytes(32))


class Source:
    def __init__(self, on: bool) -> None:
        self.on = on

    def get(self, now=None):
        return cfg() if self.on else None


def controller(handler):
    return httpx.MockTransport(handler)


def make(on=True, handler=None):
    seen = []

    def default(request: httpx.Request) -> httpx.Response:
        seen.append((str(request.url), request.headers.get("authorization")))
        return httpx.Response(200, json={"ok": True})

    app = gateway.create_app(public_url="https://symphony.example", viewer_subject=OWNER, ui_token=TOKEN,
                             source=Source(on), transport=controller(handler or default), secure=False)
    return TestClient(app), seen, app


def sign_in(client, subject=OWNER, roles=("player",)):
    """Start a session the way the callback would, then hand its cookie to the client."""
    from authkit.sessions import hash_token
    token = "t" * 40
    store = client.app.state.store
    store.start_web_session(hash_token(token), subject, frozenset(roles), "sid", "refresh")
    client.cookies.set("symphony_session", token)


def test_card_and_grammar_say_what_charon_reads():
    client, _, _ = make()
    card = client.get("/.well-known/montymi.json").json()
    assert card["visibility"] == "private" and card["id"] == "symphony" and card["url"] == "https://symphony.example"
    grammar = client.get("/styx/grammar").json()
    assert [v["word"] for v in grammar["verbs"]] == ["runs"] and grammar["verbs"][0]["effect"] == "read"
    assert client.get("/styx/check", params={"q": "runs"}).json()["ok"] is True
    assert client.get("/styx/check", params={"q": "stop everything"}).json()["ok"] is False
    assert client.post("/styx/run", json={}).status_code in (404, 405)


def test_kits_document_is_public():
    client, _, _ = make()
    assert client.get("/.well-known/montymi/kits.json").json()["montymi"] == 1


def test_nobody_gets_data_without_signing_in_and_nothing_reaches_the_controller():
    client, seen, _ = make()
    assert client.get(f"/ui/api/runs").status_code == 401
    assert seen == []


def test_closed_while_sign_in_is_unavailable():
    client, seen, _ = make(on=False)
    assert client.get("/ui/api/runs").status_code == 401
    assert client.get("/api/auth/start", follow_redirects=False).status_code == 503
    assert client.get("/api/auth/me").json()["can_sign_in"] is False
    assert seen == []


def test_page_is_served_with_a_strict_csp():
    client, _, _ = make()
    r = client.get("/ui")
    assert r.status_code == 200 and "script-src 'self'" in r.headers["content-security-policy"]
    assert "frame-ancestors 'none'" in r.headers["content-security-policy"]
    assert client.get("/ui/ui.js").status_code == 200 and client.get("/ui/ui.css").status_code == 200


def test_the_owner_sees_data_through_the_internal_token_only():
    client, seen, app = make()
    sign_in(client)
    r = client.get("/ui/api/runs")
    assert r.status_code == 200 and r.json() == {"ok": True}
    assert seen == [("http://127.0.0.1:8081/ui/api/runs", f"Bearer {TOKEN}")] or seen[0][1] == f"Bearer {TOKEN}"
    assert TOKEN not in r.text and TOKEN not in str(r.headers)


@pytest.mark.parametrize("path", [
    f"runs/{RUN}", f"runs/{RUN}/events?after=3&limit=50", f"runs/{RUN}/usage",
])
def test_only_the_three_read_shapes_pass(path):
    client, _, _ = make()
    sign_in(client)
    assert client.get(f"/ui/api/{path}").status_code == 200


@pytest.mark.parametrize("path", [
    "other", "runs/../../x", f"runs/{RUN}/events?after=x", f"runs/{RUN}/events?limit=1&limit=2&limit=3",
    "runs?x=1", f"runs/sesh-{'c' * 63}", f"runs/{RUN}/stop",
])
def test_every_other_shape_is_refused_before_the_controller(path):
    client, seen, _ = make()
    sign_in(client)
    r = client.get(f"/ui/api/{path}")
    assert r.status_code == 404 and seen == []


def test_someone_else_with_a_role_is_refused():
    client, seen, _ = make()
    sign_in(client, subject="1")
    assert client.get("/ui/api/runs").status_code == 403 and seen == []


PARTNER = "403871090998304697"


def make_two():
    app = gateway.create_app(public_url="https://symphony.example", viewer_subject=f"{OWNER}, {PARTNER}", ui_token=TOKEN,
                             source=Source(True), transport=controller(lambda r: httpx.Response(200, json={"ok": True})), secure=False)
    return TestClient(app)


def test_every_named_viewer_may_look_and_nobody_else():
    for subject, status in ((OWNER, 200), (PARTNER, 200), ("1", 403)):
        client = make_two()
        sign_in(client, subject=subject)
        assert client.get("/ui/api/runs").status_code == status


def test_a_bad_entry_in_the_viewer_list_is_refused():
    for bad in (f"{OWNER},", f"{OWNER},abc", ""):
        with pytest.raises(ValueError):
            gateway.create_app(public_url="https://symphony.example", viewer_subject=bad, ui_token=TOKEN, source=Source(True))


def test_a_session_without_the_role_is_no_session():
    client, seen, _ = make()
    sign_in(client, roles=())
    assert client.get("/ui/api/runs").status_code == 401 and seen == []


def test_post_is_not_a_route_and_the_controller_failing_is_a_502():
    def broken(request):
        raise httpx.ConnectError("down")
    client, _, _ = make(handler=broken)
    sign_in(client)
    assert client.post("/ui/api/runs").status_code in (404, 405)
    assert client.get("/ui/api/runs").status_code == 502


def test_a_controller_error_body_is_not_passed_through():
    client, _, _ = make(handler=lambda r: httpx.Response(500, text="trace: secret"))
    sign_in(client)
    r = client.get("/ui/api/runs")
    assert r.status_code == 502 and "secret" not in r.text


def test_sign_in_needs_a_whole_configuration():
    for bad in ({"ui_token": "x"}, {"viewer_subject": "abc"}):
        kw = dict(public_url="https://symphony.example", viewer_subject=OWNER, ui_token=TOKEN, source=Source(True))
        kw.update(bad)
        with pytest.raises(ValueError):
            gateway.create_app(**kw)


def test_manual_sign_in_values_are_all_or_none_and_ids_only():
    ok = {"AUTH_ISSUER": "https://styx.example", "AUTH_CLIENT_ID": "123", "AUTH_PROJECT_ID": "456", "AUTH_ORG_ID": "789"}
    assert gateway.sign_in_values({}) is None
    assert gateway.sign_in_values(ok) == {"issuer": "https://styx.example", "client_id": "123", "project_id": "456", "org_id": "789"}
    assert gateway.sign_in_values({**ok, "AUTH_ORG_ID": ""})["org_id"] == ""
    for bad in ({**ok, "AUTH_CLIENT_ID": ""}, {**ok, "AUTH_ISSUER": "http://styx.example"}, {**ok, "AUTH_PROJECT_ID": "a b"}):
        with pytest.raises(ValueError):
            gateway.sign_in_values(bad)


def test_manual_values_build_a_public_client_with_no_secret(monkeypatch):
    monkeypatch.setattr(gateway, "discover", lambda issuer: cfg().provider)
    source = gateway.ConfigSource("https://symphony.example", "", bytes(32),
                                  values={"issuer": "https://styx.example", "client_id": "123", "project_id": "456", "org_id": "789"})
    c = source.get()
    assert c.client_id == "123" and c.client_secret == "" and c.token_auth == "none"
    assert c.redirect_uri == "https://symphony.example/api/auth/callback" and c.org_id == "789"
