"""The gateway's contract, with no network: a fake sign-in source, a fake controller."""
import base64
import json
from pathlib import Path
import re
import select
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from threading import Event
from urllib.parse import urljoin

import httpx
import pytest
from authkit import AppConfig, ConfigError, Identity, NotPermitted, Provider, SignedIn, sessions
from fastapi.testclient import TestClient

import app as gateway

TOKEN = "a" * 64
OWNER = "399475141119107001"
RUN = "sesh-" + "b" * 64


def cfg() -> AppConfig:
    prov = Provider("https://styx.example", "https://styx.example/a", "https://styx.example/t", "https://styx.example/j")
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

    app = gateway.create_app(public_url="https://symphony.example", ui_token=TOKEN,
                             source=Source(on), transport=controller(handler or default), secure=False)
    return TestClient(app), seen, app


def sign_in(client, subject=OWNER, roles=("player",)):
    """Start a session the way the callback would, then hand its cookie to the client."""
    from authkit.sessions import hash_token
    token = "t" * 40
    store = client.app.state.store
    assert store.session_config() is not None
    store.start_web_session(hash_token(token), subject, frozenset(roles), "sid", "refresh")
    client.cookies.set("symphony_session", token)


def test_card_and_grammar_say_what_charon_reads():
    client, _, _ = make()
    card = client.get("/.well-known/montymi.json").json()
    assert card["visibility"] == "private" and card["id"] == "symphony" and card["url"] == "https://symphony.example"
    assert "run" not in card["language"]
    grammar = client.get("/styx/grammar").json()
    assert [v["word"] for v in grammar["verbs"]] == ["runs", "run", "events", "usage"]
    assert all(v["effect"] == "read" for v in grammar["verbs"])
    assert client.get("/styx/check", params={"q": "runs"}).json()["ok"] is True
    assert client.get("/styx/check", params={"q": f"events {RUN}"}).json()["ok"] is True
    for bad in ("stop everything", "run", "run nope", f"runs {RUN}", f"retrigger {RUN}", f"run {RUN} now"):
        assert client.get("/styx/check", params={"q": bad}).json()["ok"] is False, bad


def test_body_previews_only_parse_and_do_not_consult_the_controller(caplog):
    def no_controller(_):
        pytest.fail("A preview must not read a run")

    source = Source(False)
    app = gateway.create_app(public_url="https://symphony.example", ui_token=TOKEN, source=source,
                             transport=controller(no_controller), sync_transport=controller(no_controller), secure=False)
    client = TestClient(app)
    marker = "synthetic-private-run"
    for sentence in ("runs", f"usage {RUN}", f"events {RUN}", "run " + marker, ""):
        response = client.post("/styx/check", json={"q": sentence})
        assert response.status_code == 200
        assert response.json() == gateway.check_sentence(sentence)
        assert not response.request.url.query
        assert response.headers["cache-control"] == "no-store"
    assert marker not in caplog.text


def test_body_preview_refuses_ambiguous_and_oversized_input():
    client, _, _ = make()
    for body in ({}, {"q": 1}, {"q": "runs", "dry": True}, ["runs"]):
        response = client.post("/styx/check", json=body)
        assert response.status_code == 400
        assert response.headers["cache-control"] == "no-store"
    assert client.post("/styx/check?q=old", json={"q": "runs"}).status_code == 400
    assert client.post("/styx/check", content=b"invalid").status_code == 400
    assert client.post("/styx/check", json={"q": "x" * 201}).status_code == 413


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
    assert "manifest-src 'self'" in r.headers["content-security-policy"]
    assert all(client.get("/ui/" + f).status_code == 200 for f in ("ui.js", "ferry.js", "place.js", "ui.css", "theme.js", "palettes.js", "profile-seal.js"))


def test_tv_page_can_only_connect_locally_and_still_needs_a_session():
    client, seen, _ = make()
    assert "https://edge.montymi.com" in client.get("/ui").headers["content-security-policy"]
    for path in ("/ui?tv=1", "/ui/?tv=1&resume=1"):
        policy = client.get(path).headers["content-security-policy"]
        assert "connect-src 'self';" in policy and "form-action 'none'" in policy
        assert "edge.montymi.com" not in policy
    assert client.get("/ui/api/runs?tv=1").status_code == 401
    assert seen == []


def test_maestro_is_available_before_sign_in_without_reading_runs():
    client, seen, _ = make(on=False)
    page = client.get("/ui").text
    css = client.get("/ui/ui.css").text
    manifest = "/brand/site.webmanifest"
    for path, mime in (
        ("/favicon.ico", "image/x-icon"),
        ("/apple-touch-icon.png", "image/png"),
        ("/brand/favicon.svg", "image/svg+xml"),
        ("/brand/favicon-96x96.png", "image/png"),
        ("/brand/safari-pinned-tab.svg", "image/svg+xml"),
        (manifest, "application/manifest+json"),
    ):
        assert f'href="{path}"' in page
        response = client.get(path)
        assert response.status_code == 200 and response.headers["content-type"] == mime

    for theme in ("primary", "dark"):
        path = f"/brand/symphony-mark-{theme}.svg"
        assert path in css
        response = client.get(path)
        assert response.headers["content-type"] == "image/svg+xml" and "<svg" in response.text

    spec = client.get(manifest).json()
    assert spec["name"] == "Symphony" and spec["start_url"] == "/"
    assert {icon["purpose"] for icon in spec["icons"]} == {"any", "maskable", "monochrome"}
    for icon in spec["icons"]:
        response = client.get(urljoin(manifest, icon["src"]))
        assert response.status_code == 200 and response.headers["content-type"] == icon["type"] == "image/png"
        assert response.content.startswith(b"\x89PNG\r\n\x1a\n")
        width, height = (int.from_bytes(response.content[i:i + 4], "big") for i in (16, 20))
        assert icon["sizes"] == f"{width}x{height}"

    assert client.get("/brand/unlisted.svg").status_code == 404
    assert client.post(manifest).status_code == 405
    assert client.get("/ui/api/runs").status_code == 401
    assert not seen


def test_the_owner_sees_data_through_the_internal_token_only():
    client, seen, app = make()
    sign_in(client)
    r = client.get("/ui/api/runs")
    assert r.status_code == 200 and r.json() == {"ok": True}
    assert seen == [("http://127.0.0.1:8081/ui/api/runs", f"Bearer {TOKEN}")] or seen[0][1] == f"Bearer {TOKEN}"
    assert TOKEN not in r.text and TOKEN not in str(r.headers)


@pytest.mark.parametrize("path", [
    f"runs/{RUN}", f"runs/{RUN}/events?after=3&limit=50", f"runs/{RUN}/usage",
    f"runs/{RUN}/events/7/reasoning", f"runs/{RUN}/events/123456789/reasoning",
])
def test_only_the_read_shapes_pass(path):
    client, _, _ = make()
    sign_in(client)
    assert client.get(f"/ui/api/{path}").status_code == 200


@pytest.mark.parametrize("path", [
    "other", "runs/../../x", f"runs/{RUN}/events?after=x", f"runs/{RUN}/events?limit=1&limit=2&limit=3",
    "runs?x=1", f"runs/sesh-{'c' * 63}", f"runs/{RUN}/stop",
    f"runs/{RUN}/events/0/reasoning", f"runs/{RUN}/events/1234567890/reasoning", f"runs/{RUN}/events/x/reasoning",
    f"runs/{RUN}/events/7/reasoning/more", f"runs/{RUN}/events/7/blob",
])
def test_every_other_shape_is_refused_before_the_controller(path):
    client, seen, _ = make()
    sign_in(client)
    r = client.get(f"/ui/api/{path}")
    assert r.status_code == 404 and seen == []


def test_anyone_holding_the_role_may_look_whoever_they_are():
    for subject in (OWNER, "403871090998304697", "1"):
        client, seen, _ = make()
        sign_in(client, subject=subject)
        assert client.get("/ui/api/runs").status_code == 200 and len(seen) == 1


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
    for bad in ({"ui_token": "x"},):
        kw = dict(public_url="https://symphony.example", ui_token=TOKEN, source=Source(True))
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


# ---- the language, run through a gateway's access token ----
import jwt  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import rsa  # noqa: E402

KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
GATEWAY = "404399031482113977"


class Keys:
    def key_for(self, token):
        return KEY.public_key()


def access(client_id=GATEWAY, roles=("player",), project="p", lifetime=300, subject=OWNER):
    now = int(time.time())
    claim = f"urn:zitadel:iam:org:project:{project}:roles"
    return jwt.encode({"iss": "https://styx.example", "aud": [project], "sub": subject, "client_id": client_id,
                       "iat": now, "exp": now + lifetime, claim: {r: {"o": "x"} for r in roles}}, KEY, algorithm="RS256")


def language(on=True, handler=None, clients=(GATEWAY,)):
    seen = []

    def default(request: httpx.Request) -> httpx.Response:
        assert request.method == "GET" and "cookie" not in request.headers
        seen.append((request.url.path, request.headers.get("authorization")))
        return httpx.Response(200, json={"path": request.url.path})

    app = gateway.create_app(public_url="https://symphony.example", ui_token=TOKEN, source=Source(on), secure=False,
                             sync_transport=httpx.MockTransport(handler or default), keys=Keys(), gateway_clients=clients)
    return TestClient(app), seen


def say(client, q, token=None):
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    return client.post("/styx/run", json={"q": q, "expect": "read"}, headers=headers)


def test_the_four_reads_answer_what_the_controller_says_with_the_internal_token_only():
    client, seen = language()
    token = access()
    assert say(client, "runs", token).status_code == 200
    for verb, tail in (("run", ""), ("events", "/events"), ("usage", "/usage")):
        answer = say(client, f"{verb} {RUN}", token)
        assert answer.status_code == 200 and answer.json()["result"] == {"path": f"/ui/api/runs/{RUN}{tail}"}
    assert [p for p, _ in seen][0] == "/ui/api/runs"
    assert {a for _, a in seen} == {f"Bearer {TOKEN}"}


def test_no_token_a_wrong_client_or_a_missing_role_reads_nothing():
    client, seen = language()
    assert say(client, "runs").status_code == 401
    assert say(client, "runs", "garbage").status_code == 401
    assert say(client, "runs", access(client_id="999")).status_code == 401
    assert say(client, "runs", access(project="other")).status_code == 401
    assert say(client, "runs", access(roles=())).status_code == 403
    assert say(client, "runs", access(lifetime=999999)).status_code == 401
    assert seen == []


def test_a_browser_session_is_not_a_token():
    client, seen = language()
    sign_in(client)
    assert say(client, "runs").status_code == 401
    assert seen == []


def test_closed_while_sign_in_is_unavailable_for_the_language_too():
    client, seen = language(on=False)
    assert "run" not in client.get("/.well-known/montymi.json").json()["language"]
    assert say(client, "runs", access()).status_code == 503
    assert seen == []


def test_a_sentence_that_does_not_read_is_refused_before_the_controller():
    client, seen = language()
    for q in ("stop", f"retrigger {RUN}", "run ../../x", f"events {RUN} extra"):
        answer = say(client, q, access())
        assert answer.json()["ok"] is False, q
    assert seen == []


def test_an_unknown_run_is_a_404_and_a_controller_failure_a_502_without_its_body():
    client, _ = language(handler=lambda r: httpx.Response(404, json={"error": "not found"}))
    assert say(client, f"run {RUN}", access()).status_code == 404
    client, _ = language(handler=lambda r: httpx.Response(500, text="secret-internal-detail"))
    answer = say(client, "runs", access())
    assert answer.status_code == 502 and "secret-internal-detail" not in answer.text


def test_connect_follows_the_private_card_and_binds_the_preview(caplog):
    client, seen = language()
    route = client.get("/.well-known/montymi.json").json()["language"]["run"]
    assert route == "https://symphony.example/styx/run"
    sign_in(client)
    token = access()
    caplog.set_level("INFO")
    headers = {"Authorization": f"Bearer {token}"}
    for q in ("runs", f"run {RUN}", f"events {RUN}", f"usage {RUN}"):
        preview = client.post("/styx/check", json={"q": q}).json()
        body = {"q": q, "canonical": preview["canonical"], "expect": "read"}
        result = client.post(route, json=body, headers=headers)
        assert result.status_code == 200 and result.json()["ok"]
        assert result.headers["cache-control"] == "no-store"
        for sensitive in (token, TOKEN, OWNER):
            assert sensitive not in result.text + str(result.headers) + caplog.text
    assert len(seen) == 4 and {a for _, a in seen} == {f"Bearer {TOKEN}"}


def test_run_rejects_ambiguous_and_write_requests_without_a_controller_call():
    client, seen = language()
    auth = ("Authorization", f"Bearer {access()}")
    body = {"q": "runs", "expect": "read"}
    assert client.post("/styx/run", json=body, headers=[auth, auth]).status_code == 401
    assert client.post("/styx/run?q=runs", json=body, headers=[auth]).status_code == 400
    for update, status in [({"expect": "write"}, 409), ({"canonical": "stop"}, 409),
                           ({"batch": [body]}, 400), ({"q": "x" * 201}, 413), ({"expect": []}, 400)]:
        result = client.post("/styx/run", json={**body, **update}, headers=[auth])
        assert result.status_code == status and not result.json()["ok"]
    assert seen == []


@pytest.mark.parametrize("value", [None, "", "  ", "*", "c", GATEWAY + ", c", GATEWAY + ",", GATEWAY + ",*"])
def test_unconfigured_or_invalid_gateway_only_disables_run(monkeypatch, value):
    monkeypatch.setattr(gateway.ConfigSource, "get", lambda self: cfg())
    env = {"AUTH_STATE_SECRET": "a" * 64, "SYMPHONY_UI_TOKEN": TOKEN}
    if value is not None:
        env["GATEWAY_CLIENTS"] = value
    client = TestClient(gateway.from_env(env))
    assert "run" not in client.get("/.well-known/montymi.json").json()["language"]
    assert client.get("/ui").status_code == 200
    assert client.post("/styx/check", json={"q": "runs"}).json()["ok"]
    assert say(client, "runs", access()).status_code == 503


def test_environment_names_the_only_trusted_gateways(monkeypatch):
    monkeypatch.setattr(gateway.ConfigSource, "get", lambda self: cfg())
    env = {"AUTH_STATE_SECRET": "a" * 64, "SYMPHONY_UI_TOKEN": TOKEN, "GATEWAY_CLIENTS": "1, 2"}
    create = gateway.create_app
    seen = []

    def get(request):
        seen.append(request.method)
        return httpx.Response(200, json={})

    monkeypatch.setattr(gateway, "create_app", lambda **kw: create(**kw, keys=Keys(), sync_transport=controller(get)))
    client = TestClient(gateway.from_env(env))
    assert say(client, "runs", access()).status_code == 401
    for approved in ("1", "2"):
        assert say(client, "runs", access(client_id=approved)).status_code == 200
    assert seen == ["GET", "GET"]


class Clock:
    elapsed = 0.0

    def monotonic(self):
        return self.elapsed

    def time(self):
        return 1000 + self.elapsed


@pytest.fixture
def clock(monkeypatch):
    fake = Clock()
    monkeypatch.setattr(gateway, "time", fake)
    monkeypatch.setattr(sessions, "time", fake)
    return fake


def protected_viewer(source, keys=None):
    seen = []

    def read(request):
        seen.append(request.url.path)
        return httpx.Response(200, json={})

    app = gateway.create_app(public_url="https://symphony.example", ui_token=TOKEN, source=source,
                             transport=controller(read), sync_transport=controller(read),
                             gateway_clients=(GATEWAY,), keys=keys or Keys(), secure=False)
    return TestClient(app), seen


def test_failed_refresh_closes_browser_and_run_at_exactly_one_minute(clock, caplog):
    calls = []

    def load():
        calls.append(clock.elapsed)
        if len(calls) == 2:
            raise ConfigError("private error text")
        return cfg()

    caplog.set_level("INFO")
    source = gateway.ConfigSource("https://symphony.example", "", bytes(32), load=load)
    client, seen = protected_viewer(source)
    sign_in(client)
    clock.elapsed = 59.999
    assert client.get("/ui/api/runs").status_code == say(client, "runs", access()).status_code == 200
    assert len(seen) == 2 and calls == [0]
    clock.elapsed = 60
    assert client.get("/ui/api/runs").status_code == 401
    assert say(client, "runs", access()).status_code == 503
    assert client.get("/api/auth/me").json()["signed_in"] is False
    assert "run" not in client.get("/.well-known/montymi.json").json()["language"]
    assert client.post("/styx/check", json={"q": "runs"}).json()["ok"]
    assert "private error text" not in caplog.text
    clock.elapsed = 119.999
    assert source.get() is None and calls == [0, 60] and len(seen) == 2
    clock.elapsed = 120
    assert say(client, "runs", access()).status_code == 200 and calls == [0, 60, 120]
    assert client.get("/ui/api/runs").status_code == 401


def test_signed_expiry_is_earlier_and_manual_ids_cannot_replace_a_failed_pin(clock, monkeypatch):
    expires = int(clock.time()) + 5
    found = gateway.network.Signin("https://styx.example", "c", "p", "o", expires)
    monkeypatch.setattr(gateway.network, "signin", lambda *args: found)
    monkeypatch.setattr(gateway, "discover", lambda issuer: cfg().provider)
    source = gateway.ConfigSource("https://symphony.example", "pinned", bytes(32),
                                  values={"issuer": "https://styx.example", "client_id": "manual", "project_id": "other"})
    assert source.get() == cfg()
    clock.elapsed = 4.999
    assert source.get() == cfg()
    clock.elapsed = 5
    assert source.get() is None


def test_discovery_time_counts_against_freshness(clock):
    def load():
        clock.elapsed += 60
        return cfg()

    source = gateway.ConfigSource("https://symphony.example", "", bytes(32), load=load)
    assert source.get() is None


@pytest.mark.parametrize("changed", ["rotated", "unavailable"])
def test_callback_cannot_carry_roles_across_registration_changes(clock, monkeypatch, changed):
    rotated = replace(cfg(), project_id="new", roles_claim="")

    def load():
        if clock.elapsed < 60:
            return cfg()
        if changed == "unavailable" and clock.elapsed < 120:
            raise ConfigError("registration withdrawn")
        return rotated

    def finish(original, **kwargs):
        if clock.elapsed == 0:
            assert original == cfg()
            clock.elapsed = 60
        else:
            assert original == rotated
        return SignedIn(Identity(OWNER, frozenset({"player"}), "sid", "refresh"), "/ui")

    monkeypatch.setattr(sessions, "finish_login", finish)
    client, seen = protected_viewer(gateway.ConfigSource("https://symphony.example", "", bytes(32), load=load))
    failed = client.get("/api/auth/callback", follow_redirects=False)
    assert failed.status_code == 503 and "set-cookie" not in failed.headers
    assert not client.app.state.store._rows
    assert client.get("/ui/api/runs").status_code == 401 and not seen
    clock.elapsed = 120
    assert client.get("/api/auth/callback", follow_redirects=False).status_code == 303
    assert client.get("/ui/api/runs").status_code == 200


def test_early_registration_failure_ends_a_browser_read_even_with_fresh_roles(clock):
    def load():
        if clock.elapsed >= 5:
            raise ConfigError("registration withdrawn")
        return cfg(), clock.time() + 5

    client, seen = protected_viewer(gateway.ConfigSource("https://symphony.example", "", bytes(32), load=load))
    sign_in(client)
    clock.elapsed = 4.999
    assert client.get("/ui/api/runs").status_code == 200
    clock.elapsed = 5
    assert client.get("/ui/api/runs").status_code == 401
    assert seen == ["/ui/api/runs"]


def test_overlapping_callbacks_keep_their_own_registrations(clock, monkeypatch):
    waiting, resume = Event(), Event()
    rotated = replace(cfg(), project_id="new", roles_claim="")
    source = gateway.ConfigSource("https://symphony.example", "", bytes(32),
                                  load=lambda: cfg() if clock.elapsed < 60 else rotated)
    old, _ = protected_viewer(source)
    new = TestClient(old.app)

    def finish(original, **kwargs):
        if original == cfg():
            waiting.set()
            assert resume.wait(5)
        return SignedIn(Identity(OWNER, frozenset({"player"}), "sid", "refresh"), "/ui")

    monkeypatch.setattr(sessions, "finish_login", finish)
    with ThreadPoolExecutor(max_workers=1) as executor:
        pending = executor.submit(old.get, "/api/auth/callback", follow_redirects=False)
        try:
            assert waiting.wait(5)
            clock.elapsed = 60
            assert new.get("/api/auth/callback", follow_redirects=False).status_code == 303
        finally:
            resume.set()
        assert pending.result(timeout=5).status_code == 503
    assert old.get("/ui/api/runs").status_code == 401
    assert new.get("/ui/api/runs").status_code == 200


def test_registration_rotation_during_key_lookup_blocks_previous_token_and_cookie(clock):
    class DelayedKeys(Keys):
        def key_for(self, token):
            clock.elapsed = 60
            return super().key_for(token)

    rotated = replace(cfg(), project_id="new", roles_claim="")
    source = gateway.ConfigSource("https://symphony.example", "", bytes(32),
                                  load=lambda: cfg() if clock.elapsed < 60 else rotated)
    client, seen = protected_viewer(source, DelayedKeys())
    sign_in(client)
    assert say(client, "runs", access()).status_code == 503
    assert client.get("/ui/api/runs").status_code == 401
    assert say(client, "runs", access()).status_code == 401
    assert seen == []
    assert say(client, "runs", access(project="new")).status_code == 200


def test_viewer_reads_revalidate_the_player_role_at_sixty_seconds(clock, monkeypatch):
    calls = []

    def revoked(*args, **kwargs):
        calls.append(clock.elapsed)
        raise NotPermitted()

    monkeypatch.setattr(sessions, "renew", revoked)
    client, seen = protected_viewer(Source(True))
    sign_in(client)
    clock.elapsed = 59.999
    assert client.get("/ui/api/runs").status_code == 200 and calls == []
    clock.elapsed = 60
    assert client.get("/ui/api/runs").status_code == 401
    assert calls == [60] and len(seen) == 1


# ---- configurable visibility and the gateway/controller identity boundary ----

def visibility_gateway(mode, handler):
    app = gateway.create_app(public_url="https://symphony.example", ui_token=TOKEN, source=Source(True),
                             transport=controller(handler), sync_transport=controller(handler), secure=False,
                             gateway_clients=(GATEWAY,), keys=Keys(), visibility=mode)
    return TestClient(app)


def projected(request):
    wire = request.headers[gateway.VIEWER_HEADER]
    return json.loads(base64.urlsafe_b64decode(wire + "=" * (-len(wire) % 4)))


@pytest.mark.parametrize("mode", ["shared", "per-initiator"])
@pytest.mark.parametrize("roles,admin", [(('player',), False), (('admin',), True)])
def test_both_read_surfaces_project_only_the_verified_identity(mode, roles, admin):
    seen = []

    def read(request):
        assert request.headers[gateway.VISIBILITY_HEADER] == mode
        assert request.headers["authorization"] == f"Bearer {TOKEN}"
        assert "cookie" not in request.headers
        seen.append(projected(request))
        return httpx.Response(200, json={"ok": True}, headers={gateway.VISIBILITY_HEADER: mode})

    client = visibility_gateway(mode, read)
    sign_in(client, subject="alice", roles=roles)
    # Headers from the browser or gateway caller never select another owner or grant admin review.
    spoof = {gateway.VIEWER_HEADER: "forged-admin", gateway.VISIBILITY_HEADER: "shared"}
    for path in ("runs", f"runs/{RUN}", f"runs/{RUN}/events", f"runs/{RUN}/usage"):
        assert client.get("/ui/api/" + path, headers=spoof).status_code == 200
    token = access(subject="alice", roles=roles)
    for sentence in ("runs", f"run {RUN}", f"events {RUN}", f"usage {RUN}"):
        response = client.post("/styx/run", json={"q": sentence, "expect": "read"},
                               headers={**spoof, "Authorization": f"Bearer {token}"})
        assert response.status_code == 200
    assert seen == [{"issuer": "https://styx.example", "subject": "alice", "admin": admin}] * 8
    assert client.get("/health").json()["run_visibility"] == mode


@pytest.mark.parametrize("controller_mode", [None, "shared"])
def test_private_gateway_rejects_a_controller_without_matching_enforcement(controller_mode):
    def read(request):
        headers = {} if controller_mode is None else {gateway.VISIBILITY_HEADER: controller_mode}
        return httpx.Response(200, json={"private": "must-not-escape"}, headers=headers)

    client = visibility_gateway("per-initiator", read)
    sign_in(client)
    browser = client.get("/ui/api/runs")
    language = say(client, "runs", access())
    assert browser.status_code == language.status_code == 502
    assert "must-not-escape" not in browser.text + language.text


def test_shared_gateway_rejects_an_explicit_controller_mode_mismatch():
    client = visibility_gateway("shared", lambda _: httpx.Response(200, json={},
                                headers={gateway.VISIBILITY_HEADER: "per-initiator"}))
    sign_in(client)
    assert client.get("/ui/api/runs").status_code == say(client, "runs", access()).status_code == 502


def test_private_admin_review_uses_the_renewed_role(clock, monkeypatch):
    seen = []

    def read(request):
        seen.append(projected(request))
        return httpx.Response(200, json={}, headers={gateway.VISIBILITY_HEADER: "per-initiator"})

    client = visibility_gateway("per-initiator", read)
    sign_in(client, roles=("admin",))
    assert client.get("/ui/api/runs").status_code == 200
    monkeypatch.setattr(sessions, "renew", lambda *a, **kw: Identity(OWNER, frozenset({"player"}), "sid", "refresh"))
    clock.elapsed = 60
    assert client.get("/ui/api/runs").status_code == 200
    assert [p["admin"] for p in seen] == [True, False]


@pytest.mark.parametrize("mode", ["", "private", "SHARED", " shared", "per-initiator ", None])
def test_invalid_visibility_is_a_startup_error(mode):
    with pytest.raises(ValueError, match="SYMPHONY_RUN_VISIBILITY"):
        gateway.create_app(public_url="https://symphony.example", ui_token=TOKEN, source=Source(True), visibility=mode)
    with pytest.raises(ValueError, match="SYMPHONY_RUN_VISIBILITY"):
        gateway.from_env({"AUTH_STATE_SECRET": "a" * 64, "SYMPHONY_UI_TOKEN": TOKEN, "SYMPHONY_RUN_VISIBILITY": mode})


def test_an_omitted_visibility_preserves_the_shared_policy():
    app = gateway.from_env({"AUTH_STATE_SECRET": "a" * 64, "SYMPHONY_UI_TOKEN": TOKEN})
    assert app.state.visibility == "shared"


@pytest.mark.parametrize("mode", ["shared", "per-initiator"])
def test_browser_and_connect_enforce_the_same_policy_with_the_real_controller(tmp_path, mode):
    """Exercise the complete identity boundary against real controller SQL using only loopback."""
    fixture = Path(__file__).with_name("controller_fixture.mjs")
    process = subprocess.Popen(["node", str(fixture), str(tmp_path / "runs.sqlite"), mode],
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        assert select.select([process.stdout], [], [], 10)[0], "controller fixture did not start"
        first = process.stdout.readline()
        assert first, process.stderr.read()
        started = json.loads(first)
        names = started["names"]
        app = gateway.create_app(public_url="https://symphony.example", ui_token=TOKEN, source=Source(True),
                                 controller_url=f"http://127.0.0.1:{started['port']}", secure=False,
                                 gateway_clients=(GATEWAY,), keys=Keys(), visibility=mode)
        # Keep one application event loop for the gateway's pooled AsyncClient.
        with TestClient(app) as client:
            for subject, roles in (("alice", ("player",)), ("bob", ("player",)), ("reviewer", ("admin",))):
                sign_in(client, subject=subject, roles=roles)
                token = access(subject=subject, roles=roles)
                expected = names if mode == "shared" or roles == ("admin",) else [names[0 if subject == "alice" else 1]]
                browser_list = client.get("/ui/api/runs").json()
                connect_list = say(client, "runs", token).json()["result"]
                assert {r["name"] for r in browser_list["runs"]} == {r["name"] for r in connect_list["runs"]} == set(expected)
                assert browser_list["visibility"] == connect_list["visibility"] == mode
                for listing in (browser_list, connect_list):
                    if "admin" in roles:
                        assert listing["release"] == {
                            "open_run": True, "dispatch_locked": False, "draining": False, "idle": False,
                        }
                    else:
                        assert "release" not in listing
                for name in names:
                    status = 200 if name in expected else 404
                    for verb, tail in (("run", ""), ("events", "/events"), ("usage", "/usage")):
                        assert client.get(f"/ui/api/runs/{name}{tail}").status_code == status
                        assert say(client, f"{verb} {name}", token).status_code == status
                if mode == "per-initiator" and roles == ("admin",):
                    assert browser_list["legacy_unassigned"] == connect_list["legacy_unassigned"] == 1
    finally:
        process.terminate()
        process.communicate(timeout=10)


def test_the_profile_icon_is_served_and_me_carries_the_viewers_seal():
    client, _, _ = make()
    r = client.get("/ui/profile-seal.js")
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/javascript")
    assert "profile-seal" in r.text and "script-src 'self'" in r.headers["content-security-policy"]
    sign_in(client)
    assert "seal" not in client.get("/api/auth/me").json()
    client.cookies.set("symphony_seal", "round-moss-wave")
    assert client.get("/api/auth/me").json()["seal"] == {"form": "round", "colour": "moss", "mark": "wave"}
    client.cookies.set("symphony_seal", "<script>")
    assert "seal" not in client.get("/api/auth/me").json()


def test_the_public_listener_relays_every_shipped_script_and_stylesheet():
    # The app serving a file is not enough: the listener in front of it has its own list, and a module that ui.js
    # imports but the list lacks leaves the page on "Checking sign-in".
    deploy = Path(__file__).resolve().parents[1]
    listed = re.search(r'@viewer_get ~r"(.+)"$', (deploy / "bootstrap_health.exs").read_text(), re.M).group(1)
    shipped = [p.name for p in (deploy / "viewer_gateway" / "ui").iterdir() if p.suffix in (".js", ".css")]
    assert "place.js" in shipped
    assert [n for n in shipped if not re.fullmatch(listed, "/ui/" + n)] == []
