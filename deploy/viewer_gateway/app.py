"""The Symphony run viewer's gateway.

Three jobs, all read-only:

1. Sign the owner in through authkit (BrowserSessions): the flow every montymi app uses, with the `player` role
   on this app's Styx project. Only the one configured viewer subject gets past it.
2. Answer for the app to Charon: the card (`/.well-known/montymi.json`) and the grammar, so the owner can admit it
   (private) and Charon creates its Styx project and its PKCE sign-in client. The grammar has one read verb
   and no `run`: nothing can be done through Connect.
3. Serve the page and proxy `/ui/api/*` to the controller's token-gated read API, adding the internal token the
   browser never sees. Only GETs of three exact shapes pass.

It decides nothing about runs and holds no run data. Until the sign-in configuration is available it refuses
everyone: it keeps asking Charon for it (a minute apart) and opens by itself when it arrives.
"""

from __future__ import annotations

import hmac
import logging
import os
import re
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
from authkit import AppConfig, ConfigError, SignInFailed, discover, network
from authkit.kits import router as kits_router
from authkit.sessions import BrowserSessions, StoredSession
from fastapi import FastAPI, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, RedirectResponse, Response
from langkit import Verb, accepted, grammar, refused, token

log = logging.getLogger("symphony.viewer")

APP_ID = "symphony"
RETRY_S = 60
REFRESH_S = 10 * 60
AUTH_PATH = "/api/auth"
UI_DIR = Path(__file__).parent / "ui"
RUN = r"sesh-[0-9a-f]{64}"
API_PATH = re.compile(rf"^(runs|runs/{RUN}|runs/{RUN}/events|runs/{RUN}/usage)$")
API_QUERY = re.compile(r"^(?:(?:after|limit)=[0-9]{1,9}(?:&(?:after|limit)=[0-9]{1,9})?)?$")
CSP = (
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; "
    "base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
)
HEADERS = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
}

GRAMMAR = grammar(
    "the symphony language",
    "One sentence reads what Symphony's agents have done: runs lists them. Nothing here can change anything.",
    [Verb("runs", "question", "read", "Symphony's recent runs, newest first, with their state and spend.")],
    ["runs", "runs", "runs"],
)


def card(public_url: str) -> dict[str, Any]:
    return {
        "id": APP_ID,
        "project": APP_ID,
        "name": "Symphony",
        "about": "Watch Symphony's agents at work: runs, steps, proposed edits and what they cost.",
        "url": public_url,
        "health": f"{public_url}/health",
        "repo": "montymi/symphony",
        "visibility": "private",
        "language": {
            "name": GRAMMAR["name"],
            "check": f"{public_url}/styx/check?q={{query}}",
            "grammar": f"{public_url}/styx/grammar",
        },
        "montymi": 2,
    }


def check_sentence(query: str) -> dict[str, Any]:
    """`runs` is the one sentence there is. Anything else is refused with what to type."""
    words = query.strip().split()
    if words == ["runs"]:
        return accepted(GRAMMAR, "runs", [token("runs", 0, "verb")])
    return refused("Symphony reads one sentence: type runs.", 0, [], ["runs"])


class ConfigSource:
    """The sign-in configuration, read from Charon (signed, against the pinned network key). Closed until it
    arrives; then cached, refreshed in the background, and retried a minute after any failure."""

    def __init__(self, public_url: str, network_key: str, state_secret: bytes, load=None, values: dict | None = None) -> None:
        self.public_url, self.network_key, self.state_secret = public_url, network_key, state_secret
        self.values = values
        self._load = load or (self._from_values if values else self._from_charon)
        self._cfg: AppConfig | None = None
        self._tried = 0.0
        self._loaded = 0.0

    def _from_values(self) -> AppConfig:
        """The sign-in registration the owner made in Styx by hand (a PKCE public client): ids, never a secret."""
        v = self.values
        return AppConfig(
            app=APP_ID,
            provider=discover(v["issuer"]),
            client_id=v["client_id"],
            client_secret="",
            token_auth="none",
            redirect_uri=f"{self.public_url}{AUTH_PATH}/callback",
            project_id=v["project_id"],
            org_id=v.get("org_id", ""),
            state_secret=self.state_secret,
        )

    def _from_charon(self) -> AppConfig:
        found = network.signin(APP_ID, self.public_url, self.network_key)
        return AppConfig(
            app=APP_ID,
            provider=discover(found.issuer),
            client_id=found.client_id,
            client_secret="",
            token_auth="none",
            redirect_uri=f"{self.public_url}{AUTH_PATH}/callback",
            project_id=found.project_id,
            org_id=found.org_id,
            state_secret=self.state_secret,
        )

    def get(self, now: float | None = None) -> AppConfig | None:
        now = time.time() if now is None else now
        stale = self._cfg is None or now - self._loaded > REFRESH_S
        if stale and now - self._tried >= RETRY_S:
            self._tried = now
            try:
                self._cfg, self._loaded = self._load(), now
            except (ConfigError, SignInFailed, httpx.HTTPError, ValueError, KeyError) as error:
                log.info("viewer_sign_in_unavailable reason=%s", type(error).__name__)
        return self._cfg


@dataclass
class _Session:
    token_hash: str
    subject: str
    roles: frozenset[str]
    session_id: str | None
    refresh_token: str | None
    renewed_at: float


class MemorySessions:
    """Browser sessions kept in this process: only the hash of a cookie token, never the token. A restart signs the
    viewer out, which costs one click; nothing durable holds a refresh token."""

    def __init__(self) -> None:
        self._rows: dict[str, _Session] = {}
        self._lock = threading.Lock()

    def web_session(self, token_hash: str) -> StoredSession | None:
        with self._lock:
            return self._rows.get(token_hash)  # type: ignore[return-value]

    def start_web_session(self, token_hash, subject, roles, session_id, refresh_token) -> None:
        with self._lock:
            if len(self._rows) >= 64:
                self._rows.pop(next(iter(self._rows)))
            self._rows[token_hash] = _Session(token_hash, subject, roles, session_id, refresh_token, time.time())

    def renew_web_session(self, token_hash, roles, refresh_token) -> None:
        with self._lock:
            row = self._rows.get(token_hash)
            if row:
                row.roles, row.refresh_token, row.renewed_at = roles, refresh_token, time.time()

    def end_web_sessions(self, *, token_hash=None, subject=None, session_id=None) -> int:
        with self._lock:
            gone = [
                k for k, r in self._rows.items()
                if (token_hash and k == token_hash) or (subject and r.subject == subject) or (session_id and r.session_id == session_id)
            ]
            for k in gone:
                del self._rows[k]
            return len(gone)


def create_app(
    *,
    public_url: str,
    viewer_subject: str,
    ui_token: str,
    source: ConfigSource,
    controller_url: str = "http://127.0.0.1:8081",
    transport: httpx.AsyncBaseTransport | None = None,
    secure: bool = True,
) -> FastAPI:
    # One subject, or several separated by commas: everyone the operator named may look, nobody else.
    viewers = [part.strip() for part in viewer_subject.split(",")]
    if not re.fullmatch(r"[0-9a-f]{64}", ui_token) or not all(re.fullmatch(r"[0-9]{1,30}", v) for v in viewers):
        raise ValueError("invalid viewer configuration")
    store = MemorySessions()
    sessions = BrowserSessions(
        app=APP_ID,
        config=source.get,
        store=lambda: store,
        secure_cookies=secure,
        failed_url="/ui?signin={kind}",
        app_name="Symphony",
    )

    def who(request: Request) -> tuple[bool, bool]:
        """(signed in, may look): signed in through authkit, which holds the role here, and one of the subjects the operator
        named. Blocking (it may fetch the sign-in configuration or renew roles), so it never runs on the event loop."""
        subject = sessions.signed_in(request)
        if subject is None:
            return False, False
        matches = [hmac.compare_digest(subject.encode(), v.encode()) for v in viewers]  # no early exit
        return True, any(matches)

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    app.state.store = store
    client = httpx.AsyncClient(base_url=controller_url, transport=transport, timeout=10, follow_redirects=False)

    @app.middleware("http")
    async def secure_headers(request: Request, call_next):
        response = await call_next(request)
        for key, value in HEADERS.items():
            response.headers.setdefault(key, value)
        if request.url.path.startswith("/ui") and not request.url.path.startswith("/ui/api"):
            response.headers.setdefault("Content-Security-Policy", CSP)
        return response

    app.include_router(sessions.router)
    app.include_router(kits_router)

    @app.get("/")
    def root() -> RedirectResponse:
        return RedirectResponse("/ui", 303)

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {"status": "ok", "sign_in": source.get() is not None}

    @app.get("/.well-known/montymi.json")
    def the_card() -> dict[str, Any]:
        return card(public_url)

    @app.get("/styx/grammar")
    def the_grammar() -> dict[str, Any]:
        return GRAMMAR

    @app.get("/styx/check")
    def the_check(q: str = "") -> dict[str, Any]:
        return check_sentence(q[:200])

    # ---- the page: no data in it, so no credential to fetch it ----
    for path, name, kind in (
        ("/ui", "index.html", "text/html; charset=utf-8"),
        ("/ui/", "index.html", "text/html; charset=utf-8"),
        ("/ui/ui.js", "ui.js", "text/javascript; charset=utf-8"),
        ("/ui/ui.css", "ui.css", "text/css; charset=utf-8"),
    ):
        body = (UI_DIR / name).read_bytes()
        app.add_api_route(path, lambda body=body, kind=kind: Response(body, media_type=kind), methods=["GET"], include_in_schema=False)

    # ---- the data: the viewer only, through the internal token ----
    @app.get("/ui/api/{path:path}")
    async def api(path: str, request: Request) -> Response:
        signed_in, may = await run_in_threadpool(who, request)
        if not may:
            return JSONResponse({"error": "not permitted" if signed_in else "sign in first"}, 403 if signed_in else 401)
        if not API_PATH.fullmatch(path) or not API_QUERY.fullmatch(request.url.query):
            return JSONResponse({"error": "not found"}, 404)
        try:
            upstream = await client.get(
                f"/ui/api/{path}" + (f"?{request.url.query}" if request.url.query else ""),
                headers={"Authorization": f"Bearer {ui_token}"},
            )
        except httpx.HTTPError:
            return JSONResponse({"error": "controller unavailable"}, 502)
        if upstream.status_code not in (200, 400, 404) or len(upstream.content) > 4_194_304:
            return JSONResponse({"error": "controller unavailable"}, 502)
        return Response(upstream.content, upstream.status_code, media_type="application/json")

    return app


MANUAL = ("AUTH_ISSUER", "AUTH_CLIENT_ID", "AUTH_PROJECT_ID")


def sign_in_values(env: dict[str, str]) -> dict[str, str] | None:
    """The hand-made registration from the environment, all or none: ids only, and the issuer must be https."""
    given = {k: env.get(k, "") for k in (*MANUAL, "AUTH_ORG_ID")}
    if not any(given[k] for k in MANUAL):
        return None
    if not all(given[k] for k in MANUAL) or not given["AUTH_ISSUER"].startswith("https://"):
        raise ValueError("AUTH_ISSUER (https), AUTH_CLIENT_ID and AUTH_PROJECT_ID are set together")
    if any(not re.fullmatch(r"[0-9A-Za-z_.@-]{1,200}", given[k]) for k in (*MANUAL[1:], "AUTH_ORG_ID") if given[k]):
        raise ValueError("invalid sign-in id")
    return {"issuer": given["AUTH_ISSUER"].rstrip("/"), "client_id": given["AUTH_CLIENT_ID"],
            "project_id": given["AUTH_PROJECT_ID"], "org_id": given["AUTH_ORG_ID"]}


def from_env(env: dict[str, str] | None = None) -> FastAPI:
    env = dict(os.environ) if env is None else env
    public_url = env.get("SYMPHONY_PUBLIC_URL", "https://symphony.montymi.com").rstrip("/")
    if not public_url.startswith("https://"):
        raise ValueError("SYMPHONY_PUBLIC_URL must be https")
    secret = env.get("AUTH_STATE_SECRET", "")
    if not re.fullmatch(r"[0-9a-f]{64}", secret):
        raise ValueError("AUTH_STATE_SECRET must be 64 hex characters")
    source = ConfigSource(public_url, env.get("AUTH_NETWORK_KEY", ""), bytes.fromhex(secret), values=sign_in_values(env))
    return create_app(
        public_url=public_url,
        viewer_subject=env.get("SYMPHONY_VIEWER_SUBJECT", ""),
        ui_token=env.get("SYMPHONY_UI_TOKEN", ""),
        source=source,
        controller_url=env.get("SYMPHONY_CONTROLLER_URL", "http://127.0.0.1:8081"),
    )
