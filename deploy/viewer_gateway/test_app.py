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

    app = gateway.create_app(public_url="https://symphony.example", ui_token=TOKEN,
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
    assert all(client.get("/ui/" + f).status_code == 200 for f in ("ui.js", "ui.css", "theme.js", "palettes.js"))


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


def access(client_id=GATEWAY, roles=("player",), project="p", lifetime=300):
    now = int(time.time())
    claim = f"urn:zitadel:iam:org:project:{project}:roles"
    return jwt.encode({"iss": "https://styx.example", "aud": [project], "sub": OWNER, "client_id": client_id,
                       "iat": now, "exp": now + lifetime, claim: {r: {"o": "x"} for r in roles}}, KEY, algorithm="RS256")


def language(on=True, handler=None):
    seen = []

    def default(request: httpx.Request) -> httpx.Response:
        seen.append((request.url.path, request.headers.get("authorization")))
        return httpx.Response(200, json={"path": request.url.path})

    app = gateway.create_app(public_url="https://symphony.example", ui_token=TOKEN, source=Source(on), secure=False,
                             sync_transport=httpx.MockTransport(handler or default), keys=Keys())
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


def test_gateway_clients_come_from_the_environment_and_default_to_the_known_gateway(monkeypatch):
    env = {"SYMPHONY_PUBLIC_URL": "https://symphony.example", "AUTH_STATE_SECRET": "a" * 64, "SYMPHONY_UI_TOKEN": TOKEN}
    assert gateway.from_env(env) is not None
    assert gateway.GATEWAY_CLIENT == GATEWAY
    assert gateway.from_env({**env, "GATEWAY_CLIENTS": "1, 2"}) is not None
