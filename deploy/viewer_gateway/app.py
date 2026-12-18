"""The Symphony run viewer's gateway.

Four jobs, all read-only:

1. Sign the owner in through authkit (BrowserSessions): the flow every montymi app uses, with the `player` role
   on this app's Styx project. Only the one configured viewer subject gets past it.
2. Answer for the app to Charon: the card (`/.well-known/montymi.json`) and the grammar, so the owner can admit it
   (private) and Charon creates its Styx project and its PKCE sign-in client.
3. Answer the language through Connect: `runs`, `run`, `events` and `usage` read the same controller API the page
   does (`POST /styx/run`), for a Styx gateway's access token holding the player role. Nothing here changes a run.
4. Serve the page and proxy `/ui/api/*` to the controller's token-gated read API, adding the internal token the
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
from collections.abc import Collection
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Any

import httpx
import langkit
from authkit import PLAYER, AppConfig, ConfigError, SignInFailed, discover, network
from authkit.fastapi import require_bearer
from authkit.kits import router as kits_router
from authkit.sessions import BrowserSessions, StoredSession
from authkit.tokens import KeySource
from fastapi import Body, FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.encoders import jsonable_encoder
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

# The one Styx gateway whose access tokens this app trusts for the language. An id, never a secret.
GATEWAY_CLIENT = "404399031482113977"
EXAMPLE_RUN = "sesh-" + "0" * 64
BY_RUN = {"run": "One run: its ticket, revision, state and when it expires.",
          "events": "One run's trace, step by step, oldest first.",
          "usage": "What one run cost: the model calls, repository reads and units it used."}
VERBS = [
    Verb("runs", "question", "read", "Symphony's recent runs, newest first, with their state and spend."),
    *(Verb(word, "question", "read", about) for word, about in BY_RUN.items()),
]
GRAMMAR = grammar(
    "the symphony language",
    "Sentences read what Symphony's agents have done: runs lists them, and run, events and usage open one by its id. "
    "Nothing here can change anything.",
    VERBS,
    ["runs", f"run {EXAMPLE_RUN}", f"events {EXAMPLE_RUN}", f"usage {EXAMPLE_RUN}"],
    run_options=langkit.runs(),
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
    """`runs`, or `run`, `events` or `usage` and one run id. Anything else is refused with what to type."""
    found = list(re.finditer(r"\S+", query))
    word = found[0] if found else None
    if word is None or word[0].lower() not in ("runs", *BY_RUN):
        return refused("Choose runs, or run, events or usage with a run id.", word.start() if word else 0, [], GRAMMAR["examples"][:3])
    verb = word[0].lower()
    tokens = [token(word[0], word.start(), "verb")]
    if verb == "runs":
        if len(found) != 1:
            return refused("runs takes nothing after it.", found[1].start(), tokens, ["runs"])
        return accepted(GRAMMAR, "runs", tokens)
    if len(found) != 2:
        return refused(f"{verb} takes one run id, as in {verb} {EXAMPLE_RUN}.", len(query), tokens, [f"{verb} {EXAMPLE_RUN}"])
    arg = found[1]
    tokens.append(token(arg[0], arg.start(), "value"))
    if not re.fullmatch(RUN, arg[0]):
        return refused("A run id is sesh- and 64 hex digits; runs lists them.", arg.start(), tokens, ["runs"])
    return accepted(GRAMMAR, f"{verb} {arg[0]}", tokens)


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
    ui_token: str,
    source: ConfigSource,
    controller_url: str = "http://127.0.0.1:8081",
    transport: httpx.AsyncBaseTransport | None = None,
    sync_transport: httpx.BaseTransport | None = None,
    gateway_clients: Collection[str] = (GATEWAY_CLIENT,),
    keys: KeySource | None = None,
    secure: bool = True,
) -> FastAPI:
    if not re.fullmatch(r"[0-9a-f]{64}", ui_token):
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

    def who(request: Request) -> bool:
        """Signed in through authkit, which holds the role here: anyone Styx gives the player role on this app may look, and
        losing the role ends the session at the next renewal. No person is named in this service's settings. Blocking (it
        may fetch the sign-in configuration or renew roles), so it never runs on the event loop."""
        return sessions.signed_in(request) is not None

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

    @app.post("/styx/check")
    async def preview(request: Request) -> JSONResponse:
        """Parse a private sentence without fetching a run or consulting credentials."""
        headers = {"Cache-Control": "no-store"}
        media = request.headers.get("content-type", "").partition(";")[0].strip().lower()
        if request.query_params or media != "application/json":
            return JSONResponse({"error": "Send a JSON body without query parameters."}, 400, headers)
        try:
            body = await request.json()
        except (ValueError, RecursionError):
            body = None
        if not isinstance(body, dict) or set(body) != {"q"} or not isinstance(body["q"], str):
            return JSONResponse({"error": "Send one text field named q."}, 400, headers)
        if len(body["q"]) > 200:
            return JSONResponse({"error": "Sentence too long."}, 413, headers)
        return JSONResponse(check_sentence(body["q"]), headers=headers)

    # ---- the language, run: a gateway's access token with the player role, never a browser cookie ----
    reader = httpx.Client(base_url=controller_url, transport=sync_transport, timeout=10, follow_redirects=False)
    guards: dict[int, Any] = {}

    def bearer(request: Request, cfg: AppConfig):
        guard = guards.get(id(cfg))
        if guard is None:
            guards.clear()
            guard = guards[id(cfg)] = require_bearer(PLAYER, cfg, clients=tuple(gateway_clients), keys=keys)
        return guard(request)

    def controller_read(path: str) -> Any:
        try:
            upstream = reader.get(f"/ui/api/{path}", headers={"Authorization": f"Bearer {ui_token}"})
        except httpx.HTTPError:
            raise langkit.Refused(502, refused("Symphony's controller is not answering. Try again in a minute.", 0)) from None
        if upstream.status_code == 404:
            raise langkit.Refused(404, refused("There is no such run. runs lists them.", 0, [], ["runs"]))
        if upstream.status_code != 200 or len(upstream.content) > 4_194_304:
            raise langkit.Refused(502, refused("Symphony's controller is not answering. Try again in a minute.", 0))
        return upstream.json()

    def read_answer(canonical: str) -> Any:
        verb, _, run_id = canonical.partition(" ")
        if verb == "runs":
            return controller_read("runs")
        return controller_read(f"runs/{run_id}" + {"run": "", "events": "/events", "usage": "/usage"}[verb])

    @app.post("/styx/run")
    def the_run(body: Annotated[Any, Body()], request: Request):
        cfg = source.get()
        if cfg is None:
            return JSONResponse({"error": "sign-in is not available yet"}, 503)
        try:
            who_is = bearer(request, cfg)
        except HTTPException as error:
            return JSONResponse({"error": error.detail}, error.status_code, headers=error.headers)
        if not isinstance(body, dict):
            return JSONResponse(refused("Send a JSON object with q.", 0), 400)
        try:
            status, result = langkit.run_request(
                body, GRAMMAR, APP_ID,
                read=check_sentence,
                dry=lambda answer: (GRAMMAR["verbs"][0]["about"], []),
                execute=lambda answer: read_answer(answer["canonical"]),
            )
        except langkit.Refused as error:
            status, result = error.status, error.answer
        log.info("styx_run subject=%s status=%s", who_is.subject, status)
        return JSONResponse(jsonable_encoder(result), status_code=status)

    # ---- the page: no data in it, so no credential to fetch it ----
    for path, name, kind in (
        ("/ui", "index.html", "text/html; charset=utf-8"),
        ("/ui/", "index.html", "text/html; charset=utf-8"),
        ("/ui/ui.js", "ui.js", "text/javascript; charset=utf-8"),
        ("/ui/ui.css", "ui.css", "text/css; charset=utf-8"),
        ("/ui/theme.js", "theme.js", "text/javascript; charset=utf-8"),
        ("/ui/palettes.js", "palettes.js", "text/javascript; charset=utf-8"),
    ):
        body = (UI_DIR / name).read_bytes()
        app.add_api_route(path, lambda body=body, kind=kind: Response(body, media_type=kind), methods=["GET"], include_in_schema=False)

    # ---- the data: the viewer only, through the internal token ----
    @app.get("/ui/api/{path:path}")
    async def api(path: str, request: Request) -> Response:
        if not await run_in_threadpool(who, request):
            return JSONResponse({"error": "sign in first"}, 401)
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
    extra = tuple(c.strip() for c in env.get("GATEWAY_CLIENTS", "").split(",") if c.strip())
    return create_app(
        public_url=public_url,
        ui_token=env.get("SYMPHONY_UI_TOKEN", ""),
        source=source,
        controller_url=env.get("SYMPHONY_CONTROLLER_URL", "http://127.0.0.1:8081"),
        gateway_clients=extra or (GATEWAY_CLIENT,),
    )
