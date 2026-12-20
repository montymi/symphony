"""Private Styx endpoint for requesting a pinned Symphony production release.

Connect checks the owner's approval policy. Zeus checks the gateway's identity,
records one request and returns a receipt. Only the separate runner can deploy.
"""
from __future__ import annotations

import os
import re
import secrets
import sqlite3
from collections.abc import Collection, Mapping
from contextlib import closing
from typing import Annotated, Any

import langkit
from authkit import ADMIN, AppConfig, Bearer, discover, zitadel
from authkit.fastapi import mark, require_bearer
from authkit.kits import router as kits_router
from authkit.sessions import BrowserSessions
from authkit.tokens import KeySource
from fastapi import Body, Depends, FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse

from deploy.viewer_gateway.app import MemorySessions

from .queue import Queue, QueueError

PUBLIC_URL = "https://zeus.montymi.com"
GRAMMAR = langkit.grammar(
    "the zeus language",
    "Queue a Symphony production release by full commit SHA. Check progress with the returned request ID.",
    [
        langkit.Verb("release", "command", "write", "Queue one exact Symphony revision for production."),
        langkit.Verb("status", "question", "read", "Read the receipt for your release request."),
    ],
    ["release symphony " + "a" * 40, "status " + "1" * 32, "status " + "2" * 32],
    run_options=langkit.runs(version=True, idempotency=True),
)


def check(q: str) -> dict:
    if re.fullmatch(r"release symphony [0-9a-f]{40}", q):
        roles = ("verb", "name", "value")
    elif re.fullmatch(r"status [0-9a-f]{32}", q):
        roles = ("verb", "value")
    else:
        return langkit.refused("Use release symphony and a full lowercase SHA, or status and a request ID.", 0)
    words = re.finditer(r"\S+", q)
    return langkit.accepted(GRAMMAR, q, [
        langkit.token(word[0], word.start(), role) for word, role in zip(words, roles, strict=True)
    ])


def run_one(queue: Queue, seen: langkit.SQLKeys, caller: Bearer, body: Any) -> tuple[int, dict]:
    allowed = {"q", "canonical", "expect", "dry", "version", "idempotency_key"}
    if not isinstance(body, dict) or set(body) - allowed or not isinstance(body.get("q"), str):
        return 400, langkit.refused("Send one checked sentence.", 0)
    answer = check(body["q"])
    if not answer["ok"]:
        return 400, answer
    if not isinstance(body.get("canonical"), str):
        return 400, langkit.refused("Include the checked canonical sentence.", 0)
    if body["canonical"] != answer["canonical"]:
        return 409, langkit.refused("The checked sentence differs from this request.", 0)
    person = langkit.Person.of(caller)
    target = answer["canonical"].split()[-1]
    write = answer["effect"] == "write"
    version = queue.version(person.issuer, person.subject, target) if write else None
    if write and not body.get("dry"):
        key = body.get("idempotency_key")
        if not isinstance(key, str) or not key.strip() or not key.isprintable():
            return 400, langkit.refused("Provide an idempotency key for this release.", 0)
        # LangKit replays a kept answer before checking versions. Even a replay
        # must present this actor's exact, immutable target version.
        if body.get("version") is None:
            return 428, langkit.refused("Preview this release and include its version.", 0)
        if body["version"] != version:
            return 409, langkit.refused("Preview this exact release again.", 0)
    elif "idempotency_key" in body or "version" in body:
        return 400, langkit.refused("Only a release submission takes a version and idempotency key.", 0)

    def preview(_):
        if write:
            return f"Queue Symphony commit {target} for production. The runner verifies checks and waits for idle.", []
        return "Read your Symphony release receipt.", []

    def execute(_):
        if write:
            try:
                return queue.submit(person.issuer, person.subject, target)
            except QueueError:
                raise langkit.Refused(409, langkit.refused("The release request conflicts with another request.", 0)) from None
        receipt = queue.lookup(person.issuer, person.subject, target)
        if receipt is None:
            raise langkit.Refused(404, langkit.refused("No such release request.", 0))
        return receipt

    try:
        return langkit.run_request(
            body, GRAMMAR, "zeus", read=check, dry=preview, execute=execute, seen=seen, person=person,
            version=lambda: version,
        )
    except langkit.Refused as exc:
        return exc.status, exc.answer
    except (QueueError, sqlite3.Error):
        return 503, langkit.refused("The release queue is unavailable. Check before retrying.", 0)


def create_app(*, queue: Queue, cfg: AppConfig | None, gateway_clients: Collection[str] = (),
               owner_subject: str = "", public_url: str = PUBLIC_URL, keys: KeySource | None = None) -> FastAPI:
    if not re.fullmatch(r"https://[a-z0-9.-]+(?::[1-9][0-9]{0,4})?", public_url):
        raise ValueError("PUBLIC_URL must be an HTTPS origin")
    guard = None
    if cfg is not None:
        if (cfg.app != "zeus" or cfg.roles_claim != zitadel.roles_claim(cfg.project_id)
                or not cfg.provider.issuer.startswith("https://")
                or not re.fullmatch(r"[^*,\s]{1,255}", owner_subject)):
            raise ValueError("Zeus needs its own registration and one owner subject")
        guard = require_bearer(ADMIN, cfg, clients=gateway_clients, keys=keys)
    elif gateway_clients or owner_subject:
        raise ValueError("Incomplete Zeus registration")

    def owner(request: Request) -> Bearer:
        if len(request.headers.getlist("authorization")) != 1:
            raise HTTPException(401, "Expected one gateway token.", {"WWW-Authenticate": "Bearer"})
        if guard is None:
            raise HTTPException(503, "Zeus is awaiting registration.")
        principal = guard(request)
        if principal.subject != owner_subject:
            raise HTTPException(403, "Only the configured owner may use Zeus.")
        return principal

    mark(owner, ADMIN)
    with closing(queue.connect()) as db:
        db.execute(langkit.SQLKeys.SCHEMA["sqlite"])
        db.commit()
    seen = langkit.SQLKeys.of_connections(lambda: closing(queue.connect()), "sqlite")
    app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None, redirect_slashes=False)
    app.include_router(kits_router)

    # Browser sign-in is for the landing page only. The language endpoint always
    # requires a separate, verified gateway token, even for a signed-in owner.
    memory = MemorySessions(lambda: cfg)
    browser = BrowserSessions(app="zeus", app_name="Zeus", config=memory.session_config,
                              store=lambda: memory, role=ADMIN, secure_cookies=True, keys=keys)
    app.include_router(browser.router)

    @app.get("/")
    def home(request: Request):
        if cfg is None:
            account = "<p>Waiting for Styx registration.</p>"
        elif browser.signed_in(request):
            account = '<form method="post" action="/api/auth/logout"><button>Sign out</button></form>'
        else:
            account = '<a href="/api/auth/start?return_to=/">Sign in with Styx</a>'
        return HTMLResponse(
            '<!doctype html><html lang="en"><meta charset="utf-8"><title>Zeus</title>'
            '<meta name="viewport" content="width=device-width, initial-scale=1">'
            '<main><h1>Zeus</h1><p>Request a Symphony production release through Styx Connect.</p>'
            '<p>Use <code>release symphony &lt;commit SHA&gt;</code> with the full 40-character revision. '
            'Track the receipt with <code>status &lt;request ID&gt;</code>.</p>'
            + account + '</main></html>',
            headers={"Cache-Control": "no-store",
                     "Content-Security-Policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'"},
        )

    @app.get("/health")
    def health():
        return {"status": "ok", "configured": guard is not None}

    @app.get("/.well-known/montymi.json")
    def card():
        return {"montymi": 2, "id": "zeus", "project": "zeus", "name": "Zeus", "visibility": "private",
                "url": public_url, "health": public_url + "/health", "repo": "montymi/symphony",
                "about": "Request and track a Symphony production release.",
                "language": {"name": GRAMMAR["name"], "grammar": public_url + "/styx/grammar",
                             "check": public_url + "/styx/check?q={query}", "run": public_url + "/styx/run"}}

    @app.get("/styx/grammar")
    def grammar():
        return GRAMMAR

    @app.get("/styx/check")
    def check_query(q: str = ""):
        return check(q)

    @app.post("/styx/check")
    def check_body(request: Request, body: Annotated[Any, Body()]):
        if request.query_params or not isinstance(body, dict) or set(body) != {"q"} or not isinstance(body["q"], str):
            return JSONResponse(langkit.refused("Send a single q field.", 0), 400)
        return JSONResponse(check(body["q"]), headers={"Cache-Control": "no-store"})

    @app.post("/styx/run")
    def run(request: Request, body: Annotated[Any, Body()], caller: Bearer = Depends(owner)):
        if request.query_params:
            raise HTTPException(400, "Send a JSON body only.")
        status, answer = run_one(queue, seen, caller, body)
        return JSONResponse(answer, status, headers={"Cache-Control": "no-store"})

    return app


def from_env(env: Mapping[str, str] | None = None) -> FastAPI:
    env = os.environ if env is None else env
    public_url = env.get("PUBLIC_URL", PUBLIC_URL)
    issuer, project, client, owner, clients = (
        env.get(name, "") for name in ("ZEUS_AUTH_ISSUER", "ZEUS_AUTH_PROJECT_ID", "ZEUS_AUTH_CLIENT_ID",
                                      "ZEUS_OWNER_SUBJECT", "GATEWAY_CLIENTS")
    )
    if not env.get("ZEUS_DB"):
        raise ValueError("ZEUS_DB is required")
    # Before Hades has created the project, only the public contract can answer.
    if not any((issuer, project, client, owner, clients)):
        return create_app(queue=Queue(env["ZEUS_DB"]), cfg=None, public_url=public_url)
    if not all((issuer, project, client, owner, clients)) or not issuer.startswith("https://"):
        raise ValueError("Set all Zeus registration fields together with an HTTPS issuer")
    cfg = AppConfig(app="zeus", provider=discover(issuer), project_id=project, client_id=client,
                    client_secret="", token_auth="none", redirect_uri=public_url + "/api/auth/callback",
                    state_secret=secrets.token_bytes(32))  # Browser sessions and pending logins expire on restart.
    return create_app(queue=Queue(env["ZEUS_DB"]), cfg=cfg, gateway_clients=clients.split(","),
                      owner_subject=owner, public_url=public_url)
