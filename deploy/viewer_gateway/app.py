"""The Symphony run viewer's gateway.

Four jobs, all read-only:

1. Sign viewers in through authkit (BrowserSessions), with the `player` or `admin` role on this app's Styx project.
2. Answer for the app to Charon: the card (`/.well-known/montymi.json`) and the grammar, so the owner can admit it
   (private) and Charon creates its Styx project and its PKCE sign-in client.
3. Answer the language through Connect: `runs`, `run`, `events` and `usage` read the same controller API the page
   does (`POST /styx/run`), for a Styx gateway's access token holding the player role. Nothing here changes a run.
4. Serve the page and proxy `/ui/api/*` to the controller's token-gated read API, adding the internal token the
   browser never sees. Only GETs of three exact shapes pass.

The controller applies the configured shared or per-initiator visibility. Until sign-in configuration is available it refuses
everyone: it keeps asking Charon for it (a minute apart) and opens by itself when it arrives.
"""

from __future__ import annotations

import base64
import json
import logging
import os
import re
import threading
import time
from collections.abc import Callable, Collection
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Any

import httpx
import langkit
from authkit import ADMIN, PLAYER, AppConfig, ConfigError, discover, network
from authkit.fastapi import require_bearer
from authkit.kits import router as kits_router
from authkit.seal import profile_seal_js
from authkit.sessions import BrowserSessions, StoredSession, hash_token
from authkit.tokens import KeySource
from fastapi import Body, FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse, RedirectResponse, Response
from langkit import Verb, accepted, grammar, refused, token

log = logging.getLogger("symphony.viewer")

APP_ID = "symphony"
RETRY_S = 60
REFRESH_S = 60
AUTH_PATH = "/api/auth"
UI_DIR = Path(__file__).parent / "ui"
RUN = r"sesh-[0-9a-f]{64}"
API_PATH = re.compile(rf"^(runs|runs/{RUN}|runs/{RUN}/events|runs/{RUN}/usage|runs/{RUN}/events/[1-9][0-9]{{0,8}}/reasoning)$")
API_QUERY = re.compile(r"^(?:(?:after|limit)=[0-9]{1,9}(?:&(?:after|limit)=[0-9]{1,9})?)?$")
CSP_BASE = (
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; "
    "manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; "
)
# Only the controller's profile seal contacts Edge. TV sign-in uses an ordinary link.
CSP = CSP_BASE + "connect-src 'self' https://edge.montymi.com; form-action 'self'"
TV_CSP = CSP_BASE + "connect-src 'self'; form-action 'none'"
HEADERS = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
}
VISIBILITY_HEADER = "X-Symphony-Run-Visibility"
VIEWER_HEADER = "X-Symphony-Viewer"


def run_visibility(value: str = "shared") -> str:
    """An omitted setting preserves the existing shared shelf; a typo never chooses a policy."""
    if value not in ("shared", "per-initiator"):
        raise ValueError("SYMPHONY_RUN_VISIBILITY must be shared or per-initiator")
    return value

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


def card(public_url: str, *, can_run: bool = False) -> dict[str, Any]:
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
            **({"run": f"{public_url}/styx/run"} if can_run else {}),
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
    """Refresh on demand. A failed or expired registration never authorizes a request."""

    def __init__(self, public_url: str, network_key: str, state_secret: bytes, load=None, values: dict | None = None) -> None:
        self.public_url, self.network_key, self.state_secret = public_url, network_key, state_secret
        self.values = values
        self._load = load or (self._from_values if values and not network_key else self._from_charon)
        self._cfg: AppConfig | None = None
        self._deadline = self._expires = self._retry_at = 0.0
        self._lock = threading.Lock()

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

    def _from_charon(self) -> tuple[AppConfig, int]:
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
        ), found.expires_at

    def get(self, now: float | None = None) -> AppConfig | None:
        # Serialize discovery so concurrent requests cannot use the previous
        # registration while one caller is checking whether it is still valid.
        with self._lock:
            started = time.monotonic() if now is None else now
            if self._cfg is not None and started < self._deadline and time.time() < self._expires:
                return self._cfg
            self._cfg = None
            if started < self._retry_at:
                return None
            try:
                loaded = self._load()
                cfg, expires = loaded if isinstance(loaded, tuple) else (loaded, float("inf"))
                # Network and discovery time count against the minute.
                deadline = started + REFRESH_S
                finished = time.monotonic() if now is None else now
                if not isinstance(cfg, AppConfig) or finished >= deadline or not time.time() < expires:
                    raise ConfigError("Registration expired during discovery")
            except Exception as error:
                self._retry_at = (time.monotonic() if now is None else now) + RETRY_S
                log.info("viewer_sign_in_unavailable reason=%s", type(error).__name__)
                return None
            self._cfg, self._deadline, self._expires = cfg, deadline, expires
            return cfg


@dataclass
class _Session:
    token_hash: str
    subject: str
    roles: frozenset[str]
    session_id: str | None
    refresh_token: str | None
    renewed_at: float
    registration: AppConfig


class MemorySessions:
    """Browser sessions kept in this process: only the hash of a cookie token, never the token. A restart signs the
    viewer out, which costs one click; nothing durable holds a refresh token."""

    def __init__(self, config: Callable[[], AppConfig | None]) -> None:
        self._config = config
        self.registration: ContextVar[AppConfig | None] = ContextVar("viewer_registration", default=None)
        self._rows: dict[str, _Session] = {}
        self._lock = threading.Lock()

    def session_config(self) -> AppConfig | None:
        # Remember the exact registration AuthKit uses before its callback
        # exchanges the code. Another request may refresh it during that I/O.
        cfg = self._config()
        self.registration.set(cfg)
        return cfg

    def web_session(self, token_hash: str) -> StoredSession | None:
        with self._lock:
            row = self._rows.get(token_hash)
        if row is None:
            return None
        # Registration discovery can overlap logout. Check the row again after I/O.
        cfg = self._config()
        with self._lock:
            if self._rows.get(token_hash) is not row:
                return None
            if row.registration != cfg:
                del self._rows[token_hash]
                return None
            return row

    def start_web_session(self, token_hash, subject, roles, session_id, refresh_token) -> None:
        cfg = self.registration.get()
        self.registration.set(None)
        if cfg is None or cfg != self._config():
            raise HTTPException(503, "Sign-in settings changed. Please sign in again.")
        with self._lock:
            if len(self._rows) >= 64:
                self._rows.pop(next(iter(self._rows)))
            self._rows[token_hash] = _Session(token_hash, subject, roles, session_id, refresh_token, time.time(), cfg)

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
    gateway_clients: Collection[str] = (),
    keys: KeySource | None = None,
    secure: bool = True,
    visibility: str = "shared",
) -> FastAPI:
    visibility = run_visibility(visibility)
    if not re.fullmatch(r"[0-9a-f]{64}", ui_token):
        raise ValueError("invalid viewer configuration")
    store = MemorySessions(source.get)
    sessions = BrowserSessions(
        app=APP_ID,
        config=store.session_config,
        store=lambda: store,
        secure_cookies=secure,
        failed_url="/ui?signin={kind}",
        app_name="Symphony",
        role_age_s=REFRESH_S,
    )

    def controller_headers(cfg: AppConfig, subject: str, roles: Collection[str]) -> dict[str, str]:
        # Only AuthKit's verified identity reaches the controller. Never forward a caller's headers,
        # cookie, token or claimed owner. The internal bearer authenticates this gateway's projection.
        principal = {"issuer": cfg.provider.issuer, "subject": subject, "admin": ADMIN in roles}
        encoded = base64.urlsafe_b64encode(json.dumps(principal, separators=(",", ":")).encode()).decode().rstrip("=")
        return {"Authorization": f"Bearer {ui_token}", VISIBILITY_HEADER: visibility, VIEWER_HEADER: encoded}

    def who(request: Request) -> dict[str, str] | None:
        """Renew the session and read its current app roles before projecting the authenticated identity."""
        subject = sessions.signed_in(request)
        if subject is None:
            return None
        row = store.web_session(hash_token(request.cookies.get(sessions.session_cookie, "")))
        if row is None or row.subject != subject or source.get() != row.registration:
            return None
        return controller_headers(row.registration, subject, row.roles)

    def matching_visibility(upstream: httpx.Response) -> bool:
        found = upstream.headers.get(VISIBILITY_HEADER)
        # Private mode requires an enforcing controller, including during an uneven rollout.
        return found == visibility or (visibility == "shared" and found is None)

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    app.state.store = store
    app.state.visibility = visibility
    client = httpx.AsyncClient(base_url=controller_url, transport=transport, timeout=10, follow_redirects=False, trust_env=False)

    # The card and execution use the same decision. AuthKit rejects a wildcard, a
    # malformed entry or the browser's own client ID. Never salvage a partial list.
    clients = () if isinstance(gateway_clients, (str, bytes)) else tuple(gateway_clients)

    def run_guard(cfg: AppConfig | None):
        if cfg is None:
            return None
        try:
            return require_bearer(PLAYER, cfg, clients=clients, keys=keys)
        except ValueError:
            return None

    @app.middleware("http")
    async def secure_headers(request: Request, call_next):
        token = store.registration.set(None)
        try:
            response = await call_next(request)
        finally:
            store.registration.reset(token)
        for key, value in HEADERS.items():
            response.headers.setdefault(key, value)
        if request.url.path.startswith("/ui") and not request.url.path.startswith("/ui/api"):
            response.headers.setdefault("Content-Security-Policy", TV_CSP if "tv" in request.query_params else CSP)
        return response

    app.include_router(sessions.router)
    app.include_router(kits_router)

    @app.get("/")
    def root() -> RedirectResponse:
        return RedirectResponse("/ui", 303)

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {"status": "ok", "sign_in": source.get() is not None, "run_visibility": visibility}

    @app.get("/.well-known/montymi.json")
    def the_card() -> dict[str, Any]:
        return card(public_url, can_run=bool(clients) and run_guard(source.get()) is not None)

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
    reader = httpx.Client(base_url=controller_url, transport=sync_transport, timeout=10, follow_redirects=False, trust_env=False)

    def controller_read(path: str, headers: dict[str, str]) -> Any:
        try:
            upstream = reader.get(f"/ui/api/{path}", headers=headers)
        except httpx.HTTPError:
            raise langkit.Refused(502, refused("Symphony's controller is not answering. Try again in a minute.", 0)) from None
        if upstream.status_code == 404:
            raise langkit.Refused(404, refused("There is no such run. runs lists them.", 0, [], ["runs"]))
        if upstream.status_code != 200 or len(upstream.content) > 4_194_304 or not matching_visibility(upstream):
            raise langkit.Refused(502, refused("Symphony's controller is not answering. Try again in a minute.", 0))
        return upstream.json()

    def read_answer(canonical: str, cfg: AppConfig, headers: dict[str, str]) -> Any:
        # Key lookup may have crossed a registration boundary.
        if source.get() != cfg:
            raise langkit.Refused(503, refused("Gateway reads are unavailable.", 0))
        verb, _, run_id = canonical.partition(" ")
        if verb == "runs":
            return controller_read("runs", headers)
        return controller_read(f"runs/{run_id}" + {"run": "", "events": "/events", "usage": "/usage"}[verb], headers)

    @app.post("/styx/run")
    def the_run(body: Annotated[Any, Body()], request: Request):
        cfg = source.get() if clients else None
        guard = run_guard(cfg)
        if guard is None:
            return JSONResponse({"error": "Gateway reads are unavailable."}, 503)
        if len(request.headers.getlist("authorization")) != 1:
            return JSONResponse({"error": "Not signed in."}, 401, headers={"WWW-Authenticate": "Bearer"})
        try:
            bearer = guard(request)
        except HTTPException as error:
            return JSONResponse({"error": error.detail}, error.status_code, headers=error.headers)
        if (request.query_params or not isinstance(body, dict) or set(body) - {"q", "expect", "canonical", "dry"}
                or not isinstance(body.get("q"), str) or not isinstance(body.get("expect"), str)):
            return JSONResponse(refused("Send one checked sentence with q and expect.", 0), 400)
        if len(body["q"]) > 200:
            return JSONResponse(refused("Sentence too long.", 0), 413)
        try:
            status, result = langkit.run_request(
                body, GRAMMAR, APP_ID,
                read=check_sentence,
                dry=lambda answer: (GRAMMAR["verbs"][0]["about"], []),
                execute=lambda answer: read_answer(answer["canonical"], cfg, controller_headers(cfg, bearer.subject, bearer.roles)),
            )
        except langkit.Refused as error:
            status, result = error.status, error.answer
        log.info("styx_run status=%s", status)
        return JSONResponse(jsonable_encoder(result), status_code=status)

    # ---- the page: no data in it, so no credential to fetch it ----
    def static_file(name: str, kind: str):
        body = (UI_DIR / name).read_bytes()

        async def serve() -> Response:
            return Response(body, media_type=kind)

        return serve

    for path, name, kind in (
        ("/ui", "index.html", "text/html; charset=utf-8"),
        ("/ui/", "index.html", "text/html; charset=utf-8"),
        ("/ui/ui.js", "ui.js", "text/javascript; charset=utf-8"),
        ("/ui/place.js", "place.js", "text/javascript; charset=utf-8"),
        ("/ui/ferry.js", "ferry.js", "text/javascript; charset=utf-8"),
        ("/ui/ui.css", "ui.css", "text/css; charset=utf-8"),
        ("/ui/theme.js", "theme.js", "text/javascript; charset=utf-8"),
        ("/ui/palettes.js", "palettes.js", "text/javascript; charset=utf-8"),
        ("/favicon.ico", "brand/favicon.ico", "image/x-icon"),
        ("/apple-touch-icon.png", "brand/apple-touch-icon.png", "image/png"),
    ):
        app.add_api_route(path, static_file(name, kind), methods=["GET"], include_in_schema=False)

    # The header's profile icon (montymi's designkit), as the installed authkit carries it.
    @app.get("/ui/profile-seal.js", include_in_schema=False)
    def profile_seal() -> Response:
        return Response(profile_seal_js(), media_type="text/javascript; charset=utf-8")

    # Only the artwork referenced by the viewer and its manifest is public.
    for asset, kind in (
        ("favicon.svg", "image/svg+xml"),
        ("favicon-96x96.png", "image/png"),
        ("safari-pinned-tab.svg", "image/svg+xml"),
        ("symphony-mark-dark.svg", "image/svg+xml"),
        ("symphony-mark-primary.svg", "image/svg+xml"),
        ("site.webmanifest", "application/manifest+json"),
        ("icons/symphony-dark-192.png", "image/png"),
        ("icons/symphony-dark-512.png", "image/png"),
        ("icons/symphony-dark-1024.png", "image/png"),
        ("icons/symphony-dark-maskable-512.png", "image/png"),
        ("icons/symphony-dark-maskable-1024.png", "image/png"),
        ("icons/symphony-monochrome-512.png", "image/png"),
    ):
        app.add_api_route(f"/brand/{asset}", static_file(f"brand/{asset}", kind), methods=["GET"], include_in_schema=False)

    # ---- the data: the viewer only, through the internal token ----
    @app.get("/ui/api/{path:path}")
    async def api(path: str, request: Request) -> Response:
        headers = await run_in_threadpool(who, request)
        if headers is None:
            return JSONResponse({"error": "sign in first"}, 401)
        if not API_PATH.fullmatch(path) or not API_QUERY.fullmatch(request.url.query):
            return JSONResponse({"error": "not found"}, 404)
        try:
            upstream = await client.get(
                f"/ui/api/{path}" + (f"?{request.url.query}" if request.url.query else ""),
                headers=headers,
            )
        except httpx.HTTPError:
            return JSONResponse({"error": "controller unavailable"}, 502)
        if (upstream.status_code not in (200, 400, 404) or len(upstream.content) > 4_194_304
                or (upstream.status_code == 200 and not matching_visibility(upstream))):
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
    raw_clients = env.get("GATEWAY_CLIENTS", "").strip()
    return create_app(
        public_url=public_url,
        ui_token=env.get("SYMPHONY_UI_TOKEN", ""),
        source=source,
        controller_url=env.get("SYMPHONY_CONTROLLER_URL", "http://127.0.0.1:8081"),
        gateway_clients=tuple(c.strip() for c in raw_clients.split(",")) if raw_clients else (),
        visibility=run_visibility(env.get("SYMPHONY_RUN_VISIBILITY", "shared")),
    )
