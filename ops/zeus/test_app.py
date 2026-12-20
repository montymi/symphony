"""Exercise the real AuthKit token verifier and LangKit store with temporary SQLite."""
import time
from contextlib import closing
from dataclasses import replace
from urllib.parse import parse_qs, urlsplit

import jwt
import pytest
from authkit import AppConfig, Identity, Provider, SignedIn, sessions
from authkit.fastapi import unguarded_routes
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from langkit.conformance import language_problems

from . import app
from .queue import Queue

ISSUER = "https://styx.example"
OWNER = "owner"
PROJECT = "zeus-project"
CLIENT = "connect"
SHA = "a" * 40
Q = f"release symphony {SHA}"
WRITE = {"q": Q, "canonical": Q, "expect": "write"}
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
CFG = AppConfig(app="zeus", provider=Provider(ISSUER, ISSUER + "/a", ISSUER + "/t", ISSUER + "/keys"),
                project_id=PROJECT, client_id="zeus-public", client_secret="", token_auth="none",
                redirect_uri=app.PUBLIC_URL + "/api/auth/callback", state_secret=bytes(32))


class Keys:
    def key_for(self, token):
        return KEY.public_key()


def headers(*, roles=("admin",), **claims):
    now = int(time.time())
    token = jwt.encode({"iss": ISSUER, "aud": [PROJECT], "sub": OWNER, "client_id": CLIENT,
                        "iat": now, "exp": now + 300, CFG.roles_claim: list(roles), **claims}, KEY, algorithm="RS256")
    return {"Authorization": "Bearer " + token}


def client(queue, **overrides):
    args = dict(queue=queue, cfg=CFG, gateway_clients=(CLIENT,), owner_subject=OWNER, keys=Keys())
    return TestClient(app.create_app(**{**args, **overrides}), base_url=app.PUBLIC_URL)


@pytest.fixture
def queue(tmp_path):
    return Queue(tmp_path / "private" / "releases.sqlite")


def test_discovery_before_admission_and_issuer_pinning(queue, monkeypatch):
    env = {"ZEUS_DB": str(queue.path)}
    before = TestClient(app.from_env(env))
    assert before.get("/health").json()["configured"] is False
    assert before.get("/api/auth/start", follow_redirects=False).status_code == 503
    assert before.post("/api/auth/backchannel-logout").status_code == 422
    assert before.post("/styx/run", json={"q": "status " + "a" * 32, "expect": "read"}).status_code == 401
    assert before.post("/styx/run", headers=headers(), json=WRITE).status_code == 503
    card = before.get("/.well-known/montymi.json").json()
    assert card["id"] == card["project"] == "zeus" and card["visibility"] == "private"
    assert card["language"]["run"] == app.PUBLIC_URL + "/styx/run"
    assert before.get("/.well-known/montymi/kits.json").status_code == 200
    with pytest.raises(ValueError):
        app.from_env({**env, "ZEUS_AUTH_ISSUER": ISSUER})
    monkeypatch.setattr(app, "discover", lambda issuer: CFG.provider)
    configured = app.from_env({**env, "ZEUS_AUTH_ISSUER": ISSUER, "ZEUS_AUTH_PROJECT_ID": PROJECT,
                               "ZEUS_AUTH_CLIENT_ID": CFG.client_id, "ZEUS_OWNER_SUBJECT": OWNER,
                               "GATEWAY_CLIENTS": CLIENT})
    assert TestClient(configured).get("/health").json()["configured"] is True
    public = {"/", "/health", "/.well-known/montymi.json", "/.well-known/montymi/kits.json",
              "/styx/grammar", "/styx/check", "/api/auth/start", "/api/auth/callback",
              "/api/auth/me", "/api/auth/logout", "/api/auth/backchannel-logout"}
    assert unguarded_routes(configured, public) == []


def test_browser_pkce_and_session_never_authorize_a_release(queue, monkeypatch):
    c = client(queue)
    start = c.get("/api/auth/start?return_to=/", follow_redirects=False)
    assert start.status_code == 303
    url = urlsplit(start.headers["location"])
    assert (url.scheme, url.netloc, url.path) == ("https", "styx.example", "/a")
    query = parse_qs(url.query)
    assert query["client_id"] == [CFG.client_id]
    assert query["redirect_uri"] == [CFG.redirect_uri]
    assert query["code_challenge_method"] == ["S256"] and query["code_challenge"]
    assert "Secure" in start.headers["set-cookie"] and "HttpOnly" in start.headers["set-cookie"]
    monkeypatch.setattr(sessions, "finish_login", lambda *a, **kw: SignedIn(
        Identity(OWNER, frozenset({"admin"}), "sid", "refresh"), "/"))
    assert c.get("/api/auth/callback?code=test").status_code == 200
    assert c.get("/api/auth/me").json()["signed_in"] is True
    payload = {**WRITE, "version": queue.version(ISSUER, OWNER, SHA), "idempotency_key": "browser"}
    assert c.post("/styx/run", json=payload).status_code == 401
    assert c.post("/styx/run", json=payload, headers=headers(sub="other")).status_code == 403
    assert c.post("/api/auth/logout", follow_redirects=False).status_code == 303
    assert c.get("/api/auth/me").json()["signed_in"] is False
    with closing(queue.connect()) as db:
        assert db.execute("SELECT count(*) FROM releases").fetchone()[0] == 0


def test_conformance_and_closed_vocabulary(queue):
    c = client(queue)
    grammar = c.get("/styx/grammar").json()
    assert grammar["runs"] == {"version": True, "idempotency": True}
    assert [(v["word"], v["effect"]) for v in grammar["verbs"]] == [("release", "write"), ("status", "read")]
    assert not any(v.get("services") for v in grammar["verbs"])
    assert language_problems(grammar, lambda q: c.get("/styx/check", params={"q": q}).json()) == []
    for q in (Q + " --force-busy", Q + "\n", Q[:-1], Q.replace(SHA, SHA.upper()), "release symphony main",
              "release other " + SHA, "status " + "a" * 31, "status all"):
        assert c.post("/styx/check", json={"q": q}).json()["ok"] is False
        assert c.post("/styx/run", json={**WRITE, "q": q, "canonical": q, "dry": True},
                      headers=headers()).status_code == 400


def test_only_the_owner_as_zeus_admin_via_the_gateway(queue):
    c = client(queue)
    credentials = [
        ({}, 401), (headers(client_id="zeus-public"), 401), (headers(aud=["other"]), 401),
        (headers(aud=[PROJECT, "other"]), 401), (headers(iss="https://other.example"), 401),
        (headers(roles=("player",)), 403), (headers(sub="another-admin"), 403),
        (headers(roles=(), **{"urn:zitadel:iam:org:project:symphony:roles": ["admin"]}), 403),
        (list(headers().items()) * 2, 401),
    ]
    for h, code in credentials:
        assert c.post("/styx/run", headers=h, json={**WRITE, "dry": True}).status_code == code
    for options in ({"gateway_clients": ["*"]}, {"gateway_clients": [CFG.client_id]},
                    {"owner_subject": "*"}, {"cfg": replace(CFG, app="symphony")}):
        with pytest.raises(ValueError):
            client(queue, **options)


def test_only_one_canonical_versioned_write_with_a_key(queue):
    c = client(queue)
    h = headers()
    dry = c.post("/styx/run", headers=h, json={**WRITE, "dry": True}).json()
    assert dry["dry"] and SHA in dry["would"] and "production" in dry["would"]
    assert dry["version"] == queue.version(ISSUER, OWNER, SHA)
    payload = {**WRITE, "version": dry["version"], "idempotency_key": "example"}
    for field, status in (("version", 428), ("idempotency_key", 400), ("canonical", 400)):
        invalid = {k: v for k, v in payload.items() if k != field}
        assert c.post("/styx/run", json=invalid, headers=h).status_code == status
    for field in ({"force": True}, {"subject": "admin"}, {"issuer": ISSUER}, {"environment": "staging"},
                  {"batch": [payload]}, {"idempotency_key": " "}):
        assert c.post("/styx/run", json={**payload, **field}, headers=h).status_code == 400
    for field in ({"canonical": Q + "0"}, {"expect": "read"}, {"version": "stale"},
                  {"version": queue.version(ISSUER, "different", SHA)}):
        assert c.post("/styx/run", json={**payload, **field}, headers=h).status_code == 409
    assert c.post("/styx/run?force=true", json=payload, headers=h).status_code == 400
    with closing(queue.connect()) as db:
        assert db.execute("SELECT count(*) FROM releases").fetchone()[0] == 0


def test_replay_after_restart_and_private_receipts(queue, monkeypatch):
    c = client(queue)
    h = headers()
    version = c.post("/styx/run", headers=h, json={**WRITE, "dry": True}).json()["version"]
    payload = {**WRITE, "version": version, "idempotency_key": "one"}
    first = c.post("/styx/run", headers=h, json=payload).json()
    receipt = first["result"]
    assert first["capability"] == "zeus.release"
    assert receipt["state"] == "queued" and receipt["sha"] == SHA
    assert receipt["service"] == "symphony" and receipt["environment"] == "production"
    assert "subject" not in receipt and "issuer" not in receipt
    restarted = Queue(queue.path)
    monkeypatch.setattr(restarted, "submit", lambda *args: pytest.fail("replayed request reached submit"))
    c = client(restarted)
    assert c.post("/styx/run", headers=h, json=payload).json() == {**first, "replayed": True}
    assert c.post("/styx/run", headers=h, json={**payload, "version": "different"}).status_code == 409
    changed = Q.replace(SHA, "b" * 40)
    conflict = {**payload, "q": changed, "canonical": changed, "version": queue.version(ISSUER, OWNER, "b" * 40)}
    assert c.post("/styx/run", headers=h, json=conflict).status_code == 409
    status = "status " + receipt["request_id"]
    read = {"q": status, "canonical": status, "expect": "read"}
    assert c.post("/styx/run", headers=h, json=read).json()["result"] == receipt
    assert c.post("/styx/run", headers=headers(sub="other"), json=read).status_code == 403
    other = client(restarted, owner_subject="other")
    assert other.post("/styx/run", headers=headers(sub="other"), json=read).status_code == 404
    assert other.post("/styx/run", headers=headers(sub="other"), json=payload).status_code == 409
    other = client(queue, owner_subject="other")
    own_preview = {**payload, "version": queue.version(ISSUER, "other", SHA)}
    assert other.post("/styx/run", headers=headers(sub="other"), json=own_preview).status_code == 409
