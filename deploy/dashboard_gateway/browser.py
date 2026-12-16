"""Browser sign-in for the explorer, through authkit (Charon's Zitadel): the same flow the other
apps use, with no database. After the redirect round trip the person holds a signed, expiring
cookie that names their subject; the explorer needs it and the `player` role in this app's
project.

The cookie is stateless, so there is nothing to revoke server-side: it lapses after `TTL_S` and the
person signs in again, which re-checks their role. Ending a session from Zitadel (back-channel
logout) has nothing to act on here; shortening `TTL_S` is the control.
"""

from __future__ import annotations

import logging
import time
from html import escape
from typing import Annotated, Any

from authkit import PLAYER, AppConfig, NotPermitted, SignInFailed, signed
from authkit.flow import finish_login, logout_notice, safe_return_to, start_login
from fastapi import APIRouter, Form, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response

log = logging.getLogger("symphony")

SESSION_COOKIE = "symphony_session"
LOGIN_COOKIE = "symphony_login"
LOGIN_TTL_S = 10 * 60
TTL_S = 8 * 60 * 60
AUTH_PATH = "/api/auth"


class Browser:
    """Who is at the keyboard. `cfg` is None while sign-in is not set up: nobody gets in."""

    def __init__(self, source, *, secure: bool = True, role: str = PLAYER) -> None:
        self.source, self.secure, self.role = source, secure, role
        # Sessions Zitadel ended (back-channel logout). In memory: a restart forgets them, and a
        # session lives at most TTL_S, so the window is bounded.
        self._ended_sessions: set[str] = set()
        self._ended_subjects: dict[str, float] = {}

    @property
    def cfg(self) -> AppConfig | None:
        return self.source.get()

    @property
    def _purpose(self) -> str:
        return f"symphony-session:{self.cfg.app}" if self.cfg else ""

    def subject(self, request: Request) -> str | None:
        if self.cfg is None:
            return None
        sealed = signed.unsign(
            self.cfg.state_secret, self._purpose, request.cookies.get(SESSION_COOKIE)
        )
        sub = sealed.get("sub") if sealed else None
        if not (isinstance(sub, str) and sub):
            return None
        sid, issued = sealed.get("sid"), sealed.get("iat", 0)
        if sid in self._ended_sessions or issued <= self._ended_subjects.get(sub, -1.0):
            return None  # Zitadel ended this session (or every session of this person)
        return sub

    def require(self, request: Request) -> str:
        if self.cfg is None:
            raise HTTPException(503, "sign-in is not configured")
        if (sub := self.subject(request)) is None:
            raise HTTPException(401, "sign in first")
        return sub

    def router(self) -> APIRouter:
        r = APIRouter(prefix=AUTH_PATH)

        def cookie(response: Response, name: str, value: str, ttl: int, path: str) -> None:
            response.set_cookie(
                name,
                value,
                max_age=ttl,
                httponly=True,
                secure=self.secure,
                samesite="lax",
                path=path,
            )

        @r.get("/me")
        def me(request: Request) -> dict[str, Any]:
            sub = self.subject(request)
            return {
                "signed_in": sub is not None,
                "can_sign_in": self.cfg is not None,
                **({"subject": sub} if sub else {}),
            }

        @r.get("/start")
        def start(return_to: str | None = None) -> Response:
            if self.cfg is None:
                return JSONResponse({"error": "sign-in is not configured"}, 503)
            begun = start_login(self.cfg, safe_return_to(return_to))
            response = RedirectResponse(begun.url, 303)
            cookie(response, LOGIN_COOKIE, begun.cookie, LOGIN_TTL_S, AUTH_PATH)
            return response

        @r.get("/callback")
        def callback(
            request: Request,
            code: str | None = None,
            state: str | None = None,
            error: str | None = None,
        ) -> Response:
            if self.cfg is None:
                return JSONResponse({"error": "sign-in is not configured"}, 503)
            try:
                done = finish_login(
                    self.cfg,
                    cookie=request.cookies.get(LOGIN_COOKIE),
                    code=code,
                    state=state,
                    error=error,
                )
                if not done.identity.has_role(self.role):
                    raise NotPermitted("no role in this app")
            except NotPermitted:
                return _page("You are signed in, but not permitted here.", 403)
            except SignInFailed as failed:
                log.info("sign_in_failed reason=%s", type(failed).__name__)
                return _page("Sign-in did not complete.", 401, retry=True)
            response = RedirectResponse(done.return_to, 303)
            response.delete_cookie(LOGIN_COOKIE, path=AUTH_PATH)
            who = {
                "sub": done.identity.subject,
                "sid": done.identity.session_id,
                "iat": time.time(),
            }
            token = signed.sign(self.cfg.state_secret, self._purpose, who, TTL_S)
            cookie(response, SESSION_COOKIE, token, TTL_S, "/")
            return response

        @r.post("/backchannel-logout")
        def backchannel(logout_token: Annotated[str, Form()]) -> Response:
            """Zitadel ending a session (a sign-out elsewhere, a removed role)."""
            if self.cfg is None:
                return JSONResponse({"error": "sign-in is not configured"}, 503)
            try:
                notice = logout_notice(self.cfg, logout_token)
            except SignInFailed:
                return JSONResponse({"error": "not a logout notice"}, 400)
            if notice.session_id:
                self._ended_sessions.add(notice.session_id)
            if notice.subject:
                self._ended_subjects[notice.subject] = time.time()
            return JSONResponse({"ended": True})

        @r.post("/logout")
        def logout() -> Response:
            response = RedirectResponse("/", 303)
            response.delete_cookie(SESSION_COOKIE, path="/")
            return response

        return r


def _page(message: str, status: int, retry: bool = False) -> HTMLResponse:
    link = f'<p><a href="{AUTH_PATH}/start">Try again</a></p>' if retry else ""
    body = (
        "<!doctype html><meta charset=utf-8><title>Symphony</title>"
        ''
        '<body style="font:16px system-ui;margin:3rem"><h1>'
        'Symphony'
        f"<p>{escape(message)}</p>{link}"
    )
    return HTMLResponse(body, status, headers={"Cache-Control": "no-store"})
