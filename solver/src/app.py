"""WSGI HTTP surface for the loopback-only slider solver.

The application is deliberately built on the standard library only: the solver
must stay runnable on the bare Windows native side, and every dependency above
the engine is optional. ``create_app(config, engine)`` returns a callable WSGI
application, while ``SolverApp.handle_request`` exposes the pure request logic
so the offline tests can drive it without opening a socket.

Contract:

* ``GET /health`` -> ``200 {"ok": true, "service": "xianyu-slider-solver",
  "mode": "windows-native"}``
* ``POST /api/captcha/slider-solve`` -> HMAC secret check (``X-Slider-Secret``
  header or ``secret_key`` body field, constant-time), strict input validation,
  then ``engine.solve(SolveRequest)`` serialized through ``SolveResult``.

Secrets, request URLs and filesystem paths are never echoed back.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import threading
from functools import partial
from socketserver import ThreadingMixIn
from typing import Any, Iterable, Mapping, MutableMapping, cast
from urllib.parse import urlsplit
from wsgiref.simple_server import WSGIServer, make_server as _wsgi_make_server

from auth import SECRET_HEADER, verify_secret
from config import LOOPBACK_HOST, SolverConfig
from engine import SolveMode, SolveRequest, SliderSolverEngine

logger = logging.getLogger("xianyu.solver.app")

SERVICE_NAME = "xianyu-slider-solver"
SERVICE_MODE = "windows-native"

HEALTH_PATH = "/health"
SOLVE_PATH = "/api/captcha/slider-solve"

DEFAULT_BROWSER_TIMEOUT = 60.0
MIN_BROWSER_TIMEOUT = 5.0
MAX_BROWSER_TIMEOUT = 300.0
VALID_MODES = ("auto", "manual_fallback")
_VALID_SCHEMES = ("http", "https")
_MAX_ACCOUNT_ID_LEN = 128
_MAX_BODY_BYTES = 64 * 1024

_JSON_CONTENT_TYPE = "application/json; charset=utf-8"


class SolverRequestError(Exception):
    """Raised when an inbound solve request violates the contract."""

    def __init__(self, status: int, code: str) -> None:
        super().__init__(code)
        self.status = status
        self.code = code


def _header_lookup(headers: Mapping[str, str], name: str) -> str | None:
    lowered = name.lower()
    for key, value in headers.items():
        if key.lower() == lowered:
            return value
    return None


def _json_bytes(payload: Mapping[str, Any]) -> bytes:
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode(
        "utf-8"
    )


def _coerce_timeout(raw: Any) -> float:
    if raw is None:
        return DEFAULT_BROWSER_TIMEOUT
    if isinstance(raw, bool):
        raise SolverRequestError(400, "invalid_browser_timeout")
    if isinstance(raw, (int, float)):
        value = float(raw)
    elif isinstance(raw, str):
        try:
            value = float(raw.strip())
        except ValueError as exc:
            raise SolverRequestError(400, "invalid_browser_timeout") from exc
    else:
        raise SolverRequestError(400, "invalid_browser_timeout")
    if not MIN_BROWSER_TIMEOUT <= value <= MAX_BROWSER_TIMEOUT:
        raise SolverRequestError(400, "invalid_browser_timeout")
    return value


def _validate_url(raw: Any) -> str:
    if not isinstance(raw, str) or not raw.strip():
        raise SolverRequestError(400, "invalid_url")
    url = raw.strip()
    parts = urlsplit(url)
    if parts.scheme.lower() not in _VALID_SCHEMES or not parts.netloc:
        raise SolverRequestError(400, "invalid_url")
    return url


def _validate_account_id(raw: Any) -> str:
    if not isinstance(raw, str):
        raise SolverRequestError(400, "invalid_account_id")
    account_id = raw.strip()
    if not account_id or len(account_id) > _MAX_ACCOUNT_ID_LEN:
        raise SolverRequestError(400, "invalid_account_id")
    for char in account_id:
        if char.isspace() or not (char.isalnum() or char in "_.-:@"):
            raise SolverRequestError(400, "invalid_account_id")
    return account_id


def _validate_mode(raw: Any) -> str:
    if raw is None:
        return "auto"
    if not isinstance(raw, str):
        raise SolverRequestError(400, "invalid_mode")
    mode = raw.strip()
    if mode not in VALID_MODES:
        raise SolverRequestError(400, "invalid_mode")
    return mode


def _decode_payload(body: bytes) -> dict[str, Any]:
    if not body:
        return {}
    try:
        decoded = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise SolverRequestError(400, "invalid_json") from exc
    if not isinstance(decoded, dict):
        raise SolverRequestError(400, "invalid_payload")
    return decoded


def _run_awaitable(result: Any) -> Any:
    """Resolve ``result`` whether it is a plain value or a coroutine."""

    if not inspect.isawaitable(result):
        return result

    async def _await() -> Any:
        return await result

    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(_await())

    box: dict[str, Any] = {}

    def _target() -> None:
        try:
            box["value"] = asyncio.run(_await())
        except BaseException as exc:  # pragma: no cover - re-raised below
            box["error"] = exc

    worker = threading.Thread(target=_target, daemon=True)
    worker.start()
    worker.join()
    if "error" in box:
        raise box["error"]
    return box.get("value")


class SolverApp:
    """Pure request handler plus WSGI adapter for the slider solver."""

    def __init__(self, config: SolverConfig, engine: SliderSolverEngine) -> None:
        self._config = config
        self._engine = engine

    # -------------------------------------------------------------- core logic
    def handle_request(
        self,
        method: str,
        path: str,
        headers: Mapping[str, str] | None = None,
        body: bytes = b"",
    ) -> tuple[int, dict[str, Any]]:
        path = path or "/"
        method = (method or "").upper()
        headers = headers or {}

        if path == HEALTH_PATH:
            if method != "GET":
                return 405, {"ok": False, "error": "method_not_allowed"}
            return 200, {
                "ok": True,
                "service": SERVICE_NAME,
                "mode": SERVICE_MODE,
            }

        if path == SOLVE_PATH:
            if method != "POST":
                return 405, {"ok": False, "error": "method_not_allowed"}
            return self._handle_solve(headers, body)

        return 404, {"ok": False, "error": "not_found"}

    def _handle_solve(
        self, headers: Mapping[str, str], body: bytes
    ) -> tuple[int, dict[str, Any]]:
        try:
            payload = _decode_payload(body)
        except SolverRequestError as exc:
            return exc.status, {"ok": False, "error": exc.code}

        provided = _header_lookup(headers, SECRET_HEADER)
        if provided is None:
            candidate = payload.get("secret_key")
            provided = candidate if isinstance(candidate, str) else None
        if not verify_secret(provided, self._config.secret):
            return 401, {"ok": False, "error": "unauthorized"}

        try:
            url = _validate_url(payload.get("url"))
            account_id = _validate_account_id(payload.get("account_id"))
            browser_timeout = _coerce_timeout(payload.get("browser_timeout"))
            mode = _validate_mode(payload.get("mode"))
        except SolverRequestError as exc:
            return exc.status, {"ok": False, "error": exc.code}

        req = SolveRequest(
            url=url,
            account_id=account_id,
            browser_timeout=browser_timeout,
            mode=cast(SolveMode, mode),
        )
        try:
            result = _run_awaitable(self._engine.solve(req))
        except Exception:
            logger.exception("solver engine call failed account=%s", account_id)
            return 500, {"ok": False, "error": "solver_failed"}

        if result is None:
            return 500, {"ok": False, "error": "solver_failed"}
        if hasattr(result, "to_dict"):
            return 200, dict(result.to_dict())
        if isinstance(result, Mapping):
            return 200, dict(result)
        return 500, {"ok": False, "error": "solver_failed"}

    # ------------------------------------------------------------- WSGI bridge
    def __call__(
        self,
        environ: MutableMapping[str, Any],
        start_response: Any,
    ) -> Iterable[bytes]:
        method = str(environ.get("REQUEST_METHOD", "GET"))
        path = str(environ.get("PATH_INFO", "/") or "/")
        headers = self._environ_headers(environ)

        try:
            length = int(environ.get("CONTENT_LENGTH") or 0)
        except (TypeError, ValueError):
            length = 0
        if length > _MAX_BODY_BYTES:
            return self._respond(
                start_response, 413, {"ok": False, "error": "payload_too_large"}
            )
        length = max(0, length)
        stream = environ.get("wsgi.input")
        body = b""
        if length and stream is not None:
            body = stream.read(length)

        status, payload = self.handle_request(method, path, headers, body)
        return self._respond(start_response, status, payload)

    @staticmethod
    def _respond(
        start_response: Any,
        status: int,
        payload: Mapping[str, Any],
    ) -> list[bytes]:
        data = _json_bytes(payload)
        reason = _STATUS_REASONS.get(status, "Unknown")
        start_response(
            f"{status} {reason}",
            [
                ("Content-Type", _JSON_CONTENT_TYPE),
                ("Content-Length", str(len(data))),
                ("Cache-Control", "no-store"),
            ],
        )
        return [data]

    @staticmethod
    def _environ_headers(environ: Mapping[str, Any]) -> dict[str, str]:
        headers: dict[str, str] = {}
        for key, value in environ.items():
            if key == "CONTENT_TYPE":
                headers["Content-Type"] = str(value)
            elif key == "CONTENT_LENGTH":
                headers["Content-Length"] = str(value)
            elif key.startswith("HTTP_"):
                name = "-".join(part.capitalize() for part in key[5:].split("_"))
                headers[name] = str(value)
        return headers


_STATUS_REASONS = {
    200: "OK",
    400: "Bad Request",
    401: "Unauthorized",
    404: "Not Found",
    405: "Method Not Allowed",
    413: "Payload Too Large",
    422: "Unprocessable Entity",
    500: "Internal Server Error",
}


class _ThreadingWSGIServer(ThreadingMixIn, WSGIServer):
    daemon_threads = True


make_server = partial(_wsgi_make_server, server_class=_ThreadingWSGIServer)


def create_app(config: SolverConfig, engine: SliderSolverEngine) -> SolverApp:
    """Build the WSGI application for ``config`` and ``engine``."""

    return SolverApp(config, engine)


def make_loopback_server(
    config: SolverConfig, app: SolverApp
) -> WSGIServer:
    """Create a server bound strictly to the loopback IPv4 host."""

    if config.host != LOOPBACK_HOST:
        raise ValueError(
            f"solver must bind {LOOPBACK_HOST}, refusing {config.host!r}"
        )
    return make_server(config.host, config.port, app)


def serve(config: SolverConfig, engine: SliderSolverEngine) -> None:
    """Run the solver until interrupted, serving loopback only."""

    app = create_app(config, engine)
    server = make_loopback_server(config, app)
    logger.info(
        "slider solver listening on http://%s:%s (mode=%s)",
        config.host,
        config.port,
        SERVICE_MODE,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:  # pragma: no cover - interactive shutdown
        logger.info("slider solver interrupted, shutting down")
    finally:
        server.server_close()
