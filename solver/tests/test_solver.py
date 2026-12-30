"""Offline adversarial tests for the standalone slider solver.

The suite drives ``config`` / ``auth`` / ``engine`` / ``app`` with fake drivers,
a controllable clock and mocks only. No sockets, no real browser, no network.
It is written on stdlib ``unittest`` so it runs with the bare interpreter and is
also collectable by pytest (``testpaths = ["tests"]`` in ``pyproject.toml``).

Coverage targets:

* loopback-only configuration and ``127.0.0.1`` binding enforcement;
* constant-time secret verification (missing / wrong / empty);
* account-scoped mutex re-entry rejection, cooldown and failure breaker;
* two-phase degradation (auto -> visible desktop manual take-over);
* manual take-over timeout cleanup (driver ``close`` always invoked);
* request validation (bad URL scheme, empty fields, bad mode/timeout);
* HMAC header and body-field authentication on the HTTP surface.
"""

from __future__ import annotations

import asyncio
import http.client
import io
import json
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

SRC = Path(__file__).resolve().parent.parent / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

import app as app_module  # noqa: E402
from auth import SECRET_HEADER, verify_secret  # noqa: E402
from config import (  # noqa: E402
    DEFAULT_COOLDOWN_SEC,
    DEFAULT_MAX_AUTO_RETRIES,
    DEFAULT_PORT,
    LOOPBACK_HOST,
    SolverConfig,
    SolverConfigError,
    load_solver_config,
)
from engine import (  # noqa: E402
    DEFAULT_BROWSER_TIMEOUT,
    SliderSolverEngine,
    SolveRequest,
    SolveResult,
)


URL = "https://example.com/punish?token=redacted"
ACCOUNT = "acc-001"


class FakeClock:
    """Monotonic clock that advances by a fixed step on each read."""

    def __init__(self, start: float = 1000.0, step: float = 0.0) -> None:
        self._value = start
        self._step = step

    def __call__(self) -> float:
        current = self._value
        self._value += self._step
        return current

    def advance(self, seconds: float) -> None:
        self._value += seconds


def make_config(**overrides: object) -> SolverConfig:
    data = {
        "host": LOOPBACK_HOST,
        "port": 18781,
        "secret": "top-secret",
        "cooldown_sec": 180,
        "max_auto_retries": 2,
    }
    data.update(overrides)
    return SolverConfig(**data)  # type: ignore[arg-type]


class ScriptedSyncDriver:
    """Synchronous auto driver returning a preset payload or ``None``."""

    def __init__(self, payload: object = None, raises: Exception | None = None) -> None:
        self.payload = payload
        self.raises = raises
        self.calls: list[tuple[str, str, bool]] = []

    def solve(
        self, url: str, account_id: str, show_browser: bool = False
    ) -> object:
        self.calls.append((url, account_id, show_browser))
        if self.raises is not None:
            raise self.raises
        return self.payload


class ScriptedManualDriver:
    """Manual driver with scripted polls; records open/close calls."""

    def __init__(self, cookies_after: int | None = None) -> None:
        self.cookies_after = cookies_after
        self.opened: list[tuple[str, str]] = []
        self.closed: list[str] = []
        self.poll_calls = 0

    def open(self, url: str, account_id: str) -> None:
        self.opened.append((url, account_id))

    def poll(self, account_id: str) -> object:
        self.poll_calls += 1
        if self.cookies_after is not None and self.poll_calls >= self.cookies_after:
            return {"cna": "value"}
        return None

    def close(self, account_id: str) -> None:
        self.closed.append(account_id)


def run(coro):
    return asyncio.run(coro)


class ConfigTests(unittest.TestCase):
    def test_defaults_and_base_url(self) -> None:
        config = load_solver_config({})
        self.assertEqual(config.host, LOOPBACK_HOST)
        self.assertEqual(config.port, DEFAULT_PORT)
        self.assertEqual(config.cooldown_sec, DEFAULT_COOLDOWN_SEC)
        self.assertEqual(config.max_auto_retries, DEFAULT_MAX_AUTO_RETRIES)
        self.assertEqual(config.base_url, f"http://{LOOPBACK_HOST}:{DEFAULT_PORT}")

    def test_rejects_non_loopback_hosts(self) -> None:
        for host in ("0.0.0.0", "localhost", "::1", "192.168.1.10"):
            with self.subTest(host=host):
                with self.assertRaises(SolverConfigError):
                    load_solver_config({"XY_SOLVER_HOST": host})

    def test_accepts_explicit_loopback_and_trims(self) -> None:
        config = load_solver_config({"XY_SOLVER_HOST": f"  {LOOPBACK_HOST}  "})
        self.assertEqual(config.host, LOOPBACK_HOST)

    def test_port_and_numeric_validation(self) -> None:
        with self.assertRaises(SolverConfigError):
            load_solver_config({"XY_SOLVER_PORT": "0"})
        with self.assertRaises(SolverConfigError):
            load_solver_config({"XY_SOLVER_PORT": "70000"})
        with self.assertRaises(SolverConfigError):
            load_solver_config({"XY_SOLVER_PORT": "not-a-port"})
        with self.assertRaises(SolverConfigError):
            load_solver_config({"XY_SOLVER_COOLDOWN_SEC": "-1"})
        with self.assertRaises(SolverConfigError):
            load_solver_config({"XY_SOLVER_MAX_AUTO_RETRIES": "-2"})

    def test_secret_is_redacted_in_repr(self) -> None:
        config = load_solver_config({"XY_SLIDER_REMOTE_SECRET": "super-secret"})
        self.assertNotIn("super-secret", repr(config))


class AuthTests(unittest.TestCase):
    def test_match_and_mismatch(self) -> None:
        self.assertTrue(verify_secret("abc", "abc"))
        self.assertFalse(verify_secret("abc", "abcd"))
        self.assertFalse(verify_secret("abc", ""))

    def test_missing_values_rejected(self) -> None:
        self.assertFalse(verify_secret(None, "abc"))
        self.assertFalse(verify_secret("", "abc"))
        self.assertFalse(verify_secret(None, ""))
        self.assertFalse(verify_secret("", ""))


class BindingTests(unittest.TestCase):
    def test_make_loopback_server_rejects_non_loopback(self) -> None:
        config = make_config(host="0.0.0.0")
        with self.assertRaises(ValueError):
            app_module.make_loopback_server(config, mock.Mock())

    def test_make_loopback_server_binds_loopback(self) -> None:
        config = make_config()
        sentinel = object()
        with mock.patch.object(
            app_module, "make_server", return_value=sentinel
        ) as fake:
            result = app_module.make_loopback_server(config, mock.Mock())
        self.assertIs(result, sentinel)
        fake.assert_called_once_with(LOOPBACK_HOST, config.port, mock.ANY)


class EngineTestBase(unittest.TestCase):
    def build_engine(self, **kwargs: object) -> SliderSolverEngine:
        return SliderSolverEngine(make_config(), **kwargs)  # type: ignore[arg-type]


class EngineAutoTests(EngineTestBase):
    def test_success_returns_solved_and_resets_state(self) -> None:
        driver = ScriptedSyncDriver(payload={"cna": "ok"})
        engine = self.build_engine(playwright_driver=driver)
        result = run(engine.solve(SolveRequest(url=URL, account_id=ACCOUNT)))
        self.assertEqual(result.status, "solved")
        self.assertTrue(result.success)
        self.assertEqual(result.cookies_patch, {"cna": "ok"})
        self.assertEqual(driver.calls, [(URL, ACCOUNT, False)])

    def test_invalid_request_and_mode(self) -> None:
        engine = self.build_engine()
        self.assertEqual(
            run(engine.solve(SolveRequest(url="  ", account_id=ACCOUNT))).message,
            "invalid_request",
        )
        self.assertEqual(
            run(engine.solve(SolveRequest(url=URL, account_id="  "))).message,
            "invalid_request",
        )
        self.assertEqual(
            run(
                engine.solve(
                    SolveRequest(url=URL, account_id=ACCOUNT, mode="bogus")  # type: ignore[arg-type]
                )
            ).message,
            "invalid_mode",
        )

    def test_async_driver_not_ready_degrades_to_auto_failed(self) -> None:
        engine = self.build_engine()
        result = run(engine.solve(SolveRequest(url=URL, account_id=ACCOUNT)))
        self.assertEqual(result.status, "failed")
        self.assertEqual(result.message, "auto_failed")

    def test_driver_exception_is_swallowed_to_auto_failed(self) -> None:
        driver = ScriptedSyncDriver(raises=RuntimeError("boom"))
        engine = self.build_engine(playwright_driver=driver)
        result = run(engine.solve(SolveRequest(url=URL, account_id=ACCOUNT)))
        self.assertEqual(result.status, "failed")
        self.assertEqual(result.message, "auto_failed")


class EngineConcurrencyTests(EngineTestBase):
    def test_concurrent_reentry_rejected_as_busy(self) -> None:
        started = asyncio.Event()
        release = asyncio.Event()

        class BlockingDriver:
            async def solve(
                self, url: str, account_id: str, show_browser: bool = False
            ) -> object:
                started.set()
                await release.wait()
                return {"cna": "ok"}

        async def scenario() -> tuple[SolveResult, SolveResult]:
            engine = SliderSolverEngine(
                make_config(), playwright_driver=BlockingDriver()
            )
            first_task = asyncio.create_task(
                engine.solve(SolveRequest(url=URL, account_id=ACCOUNT))
            )
            await started.wait()
            second = await engine.solve(SolveRequest(url=URL, account_id=ACCOUNT))
            release.set()
            first = await first_task
            return first, second

        first, second = run(scenario())
        self.assertEqual(first.status, "solved")
        self.assertEqual(second.status, "failed")
        self.assertEqual(second.message, "account_busy")

    def test_aclose_releases_locks_without_error(self) -> None:
        engine = self.build_engine()
        run(engine.solve(SolveRequest(url=URL, account_id=ACCOUNT)))
        run(engine.aclose())


class EngineCooldownBreakerTests(EngineTestBase):
    def test_failure_enters_cooldown(self) -> None:
        clock = FakeClock(step=0.0)
        engine = self.build_engine(clock=clock)
        first = run(engine.solve(SolveRequest(url=URL, account_id=ACCOUNT)))
        self.assertEqual(first.message, "auto_failed")
        second = run(engine.solve(SolveRequest(url=URL, account_id=ACCOUNT)))
        self.assertEqual(second.message, "cooldown")

    def test_cooldown_expires_after_clock_advance(self) -> None:
        clock = FakeClock(step=0.0)
        engine = self.build_engine(clock=clock)
        run(engine.solve(SolveRequest(url=URL, account_id=ACCOUNT)))
        clock.advance(DEFAULT_COOLDOWN_SEC + 1)
        again = run(engine.solve(SolveRequest(url=URL, account_id=ACCOUNT)))
        self.assertEqual(again.message, "auto_failed")

    def test_breaker_opens_after_max_retries(self) -> None:
        clock = FakeClock(step=0.0)
        engine = self.build_engine(clock=clock)
        for _ in range(3):
            run(engine.solve(SolveRequest(url=URL, account_id=ACCOUNT)))
            clock.advance(DEFAULT_COOLDOWN_SEC + 1)
        tripped = run(engine.solve(SolveRequest(url=URL, account_id=ACCOUNT)))
        self.assertEqual(tripped.status, "failed")
        self.assertEqual(tripped.message, "circuit_open")

    def test_success_resets_cooldown_and_breaker(self) -> None:
        clock = FakeClock(step=0.0)
        flaky = ScriptedSyncDriver(payload=None)
        engine = self.build_engine(playwright_driver=flaky, clock=clock)
        run(engine.solve(SolveRequest(url=URL, account_id=ACCOUNT)))
        clock.advance(DEFAULT_COOLDOWN_SEC + 1)
        flaky.payload = {"cna": "ok"}
        recovered = run(engine.solve(SolveRequest(url=URL, account_id=ACCOUNT)))
        self.assertEqual(recovered.status, "solved")


class EngineManualFallbackTests(EngineTestBase):
    def test_stage_one_failure_hands_off_to_manual(self) -> None:
        auto = ScriptedSyncDriver(payload=None)
        manual = ScriptedManualDriver(cookies_after=1)
        engine = self.build_engine(
            playwright_driver=auto,
            manual_driver=manual,
            clock=FakeClock(step=0.0),
        )
        result = run(
            engine.solve(
                SolveRequest(url=URL, account_id=ACCOUNT, mode="manual_fallback")
            )
        )
        self.assertEqual(result.status, "solved")
        self.assertEqual(result.cookies_patch, {"cna": "value"})
        self.assertEqual(manual.opened, [(URL, ACCOUNT)])
        self.assertEqual(manual.closed, [ACCOUNT])

    def test_manual_timeout_returns_timeout_and_closes_driver(self) -> None:
        manual = ScriptedManualDriver(cookies_after=None)
        engine = self.build_engine(
            manual_driver=manual,
            clock=FakeClock(step=5.0),
        )
        result = run(
            engine.solve(
                SolveRequest(
                    url=URL,
                    account_id=ACCOUNT,
                    browser_timeout=5.0,
                    mode="manual_fallback",
                )
            )
        )
        self.assertEqual(result.status, "timeout")
        self.assertEqual(result.message, "manual_timeout")
        self.assertIn(ACCOUNT, manual.closed)
        self.assertGreaterEqual(manual.poll_calls, 1)

    def test_manual_driver_unavailable(self) -> None:
        auto = ScriptedSyncDriver(payload=None)
        engine = self.build_engine(
            playwright_driver=auto, clock=FakeClock(step=0.0)
        )
        result = run(
            engine.solve(
                SolveRequest(url=URL, account_id=ACCOUNT, mode="manual_fallback")
            )
        )
        self.assertEqual(result.status, "need_manual")
        self.assertEqual(result.message, "manual_driver_unavailable")

    def test_notifier_called_before_manual_phase(self) -> None:
        messages: list[str] = []
        manual = ScriptedManualDriver(cookies_after=1)
        engine = self.build_engine(
            manual_driver=manual,
            notifier=messages.append,
            clock=FakeClock(step=0.0),
        )
        run(
            engine.solve(
                SolveRequest(url=URL, account_id=ACCOUNT, mode="manual_fallback")
            )
        )
        self.assertEqual(len(messages), 1)
        self.assertIn(ACCOUNT, messages[0])


class EngineBoundaryTests(EngineTestBase):
    def test_non_finite_timeout_falls_back_to_default(self) -> None:
        engine = self.build_engine()
        for bad in (float("nan"), float("inf"), float("-inf")):
            with self.subTest(bad=bad):
                self.assertEqual(
                    engine._resolve_timeout(bad), DEFAULT_BROWSER_TIMEOUT
                )

    def test_auto_and_manual_share_single_timeout_budget(self) -> None:
        clock = FakeClock(start=1000.0, step=0.0)

        class ConsumingAutoDriver:
            def solve(
                self, url: str, account_id: str, show_browser: bool = False
            ) -> None:
                clock.advance(3.0)
                return None

        class ConsumingManualDriver:
            def __init__(self) -> None:
                self.opened: list[tuple[str, str]] = []
                self.closed: list[str] = []
                self.poll_calls = 0

            def open(self, url: str, account_id: str) -> None:
                self.opened.append((url, account_id))

            def poll(self, account_id: str) -> None:
                self.poll_calls += 1
                clock.advance(3.0)
                return None

            def close(self, account_id: str) -> None:
                self.closed.append(account_id)

        manual = ConsumingManualDriver()
        engine = SliderSolverEngine(
            make_config(),
            playwright_driver=ConsumingAutoDriver(),
            manual_driver=manual,
            clock=clock,
        )
        result = run(
            engine.solve(
                SolveRequest(
                    url=URL,
                    account_id=ACCOUNT,
                    browser_timeout=5.0,
                    mode="manual_fallback",
                )
            )
        )
        self.assertEqual((result.status, result.message), ("timeout", "manual_timeout"))
        self.assertEqual(manual.poll_calls, 1)
        self.assertEqual(manual.closed, [ACCOUNT])

    def test_aclose_skips_locked_account_state(self) -> None:
        engine = self.build_engine()
        state = engine._state_for(ACCOUNT)
        state.lock.acquire()
        try:
            run(engine.aclose())
            self.assertIn(ACCOUNT, engine._states)
        finally:
            state.lock.release()
        run(engine.aclose())
        self.assertNotIn(ACCOUNT, engine._states)

    def test_manual_open_exception_still_closes_driver(self) -> None:
        class FailingOpenManualDriver:
            def __init__(self) -> None:
                self.opened: list[tuple[str, str]] = []
                self.closed: list[str] = []

            def open(self, url: str, account_id: str) -> None:
                self.opened.append((url, account_id))
                raise RuntimeError("cannot open browser")

            def poll(self, account_id: str) -> None:
                return None

            def close(self, account_id: str) -> None:
                self.closed.append(account_id)

        manual = FailingOpenManualDriver()
        engine = self.build_engine(
            manual_driver=manual, clock=FakeClock(step=0.0)
        )
        result = run(
            engine.solve(
                SolveRequest(url=URL, account_id=ACCOUNT, mode="manual_fallback")
            )
        )
        self.assertEqual((result.status, result.message), ("failed", "manual_failed"))
        self.assertEqual(manual.opened, [(URL, ACCOUNT)])
        self.assertEqual(manual.closed, [ACCOUNT])


class FakeEngine:
    """Engine stand-in for driving ``SolverApp.handle_request``."""

    def __init__(self, result: SolveResult | None = None) -> None:
        self.result = result or SolveResult(
            success=True, status="solved", cookies_patch={"cna": "ok"}, message="solved"
        )
        self.requests: list[SolveRequest] = []

    async def solve(self, req: SolveRequest) -> SolveResult:
        self.requests.append(req)
        return self.result


def build_app(secret: str = "top-secret", engine: FakeEngine | None = None):
    config = make_config(secret=secret)
    fake_engine = engine or FakeEngine()
    return app_module.create_app(config, fake_engine), fake_engine  # type: ignore[arg-type]


class AppHttpTests(unittest.TestCase):
    def test_health(self) -> None:
        app, _ = build_app()
        status, payload = app.handle_request("GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(payload["service"], app_module.SERVICE_NAME)

    def test_unknown_path_and_wrong_method(self) -> None:
        app, _ = build_app()
        status, payload = app.handle_request("GET", "/nope")
        self.assertEqual((status, payload["error"]), (404, "not_found"))
        status, payload = app.handle_request("GET", app_module.SOLVE_PATH)
        self.assertEqual((status, payload["error"]), (405, "method_not_allowed"))

    def test_missing_secret_is_unauthorized(self) -> None:
        app, engine = build_app()
        body = b'{"url":"https://example.com/x","account_id":"acc-1"}'
        status, payload = app.handle_request(
            "POST", app_module.SOLVE_PATH, {}, body
        )
        self.assertEqual((status, payload["error"]), (401, "unauthorized"))
        self.assertEqual(engine.requests, [])

    def test_wrong_secret_is_unauthorized(self) -> None:
        app, engine = build_app()
        body = b'{"url":"https://example.com/x","account_id":"acc-1","secret_key":"bad"}'
        status, _ = app.handle_request("POST", app_module.SOLVE_PATH, {}, body)
        self.assertEqual(status, 401)
        self.assertEqual(engine.requests, [])

    def test_unconfigured_secret_never_authenticates(self) -> None:
        app, engine = build_app(secret="")
        body = b'{"url":"https://example.com/x","account_id":"acc-1","secret_key":""}'
        status, _ = app.handle_request("POST", app_module.SOLVE_PATH, {}, body)
        self.assertEqual(status, 401)
        self.assertEqual(engine.requests, [])

    def test_header_secret_authenticates_and_solves(self) -> None:
        app, engine = build_app()
        body = b'{"url":"https://example.com/x","account_id":"acc-1"}'
        headers = {SECRET_HEADER.lower(): "top-secret"}
        status, payload = app.handle_request(
            "POST", app_module.SOLVE_PATH, headers, body
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload["status"], "solved")
        self.assertEqual(len(engine.requests), 1)
        self.assertNotIn("top-secret", str(payload))

    def test_body_secret_authenticates(self) -> None:
        app, engine = build_app()
        body = (
            b'{"url":"https://example.com/x","account_id":"acc-1",'
            b'"secret_key":"top-secret"}'
        )
        status, _ = app.handle_request("POST", app_module.SOLVE_PATH, {}, body)
        self.assertEqual(status, 200)
        self.assertEqual(len(engine.requests), 1)

    def test_invalid_json_and_payload(self) -> None:
        app, _ = build_app()
        headers = {SECRET_HEADER: "top-secret"}
        status, payload = app.handle_request(
            "POST", app_module.SOLVE_PATH, headers, b"{not json"
        )
        self.assertEqual((status, payload["error"]), (400, "invalid_json"))
        status, payload = app.handle_request(
            "POST", app_module.SOLVE_PATH, headers, b"[]"
        )
        self.assertEqual((status, payload["error"]), (400, "invalid_payload"))

    def test_invalid_url_scheme_rejected(self) -> None:
        app, engine = build_app()
        headers = {SECRET_HEADER: "top-secret"}
        for url in ("javascript:alert(1)", "file:///etc/passwd", "not-a-url"):
            with self.subTest(url=url):
                body = (
                    '{"url":"%s","account_id":"acc-1"}' % url
                ).encode("utf-8")
                status, payload = app.handle_request(
                    "POST", app_module.SOLVE_PATH, headers, body
                )
                self.assertEqual((status, payload["error"]), (400, "invalid_url"))
        self.assertEqual(engine.requests, [])

    def test_empty_fields_rejected(self) -> None:
        app, engine = build_app()
        headers = {SECRET_HEADER: "top-secret"}
        status, payload = app.handle_request(
            "POST",
            app_module.SOLVE_PATH,
            headers,
            b'{"url":"","account_id":""}',
        )
        self.assertEqual((status, payload["error"]), (400, "invalid_url"))
        status, payload = app.handle_request(
            "POST",
            app_module.SOLVE_PATH,
            headers,
            b'{"url":"https://example.com/x","account_id":"  "}',
        )
        self.assertEqual((status, payload["error"]), (400, "invalid_account_id"))
        self.assertEqual(engine.requests, [])

    def test_invalid_account_id_characters_rejected(self) -> None:
        app, engine = build_app()
        headers = {SECRET_HEADER: "top-secret"}
        body = b'{"url":"https://example.com/x","account_id":"bad id!"}'
        status, payload = app.handle_request(
            "POST", app_module.SOLVE_PATH, headers, body
        )
        self.assertEqual((status, payload["error"]), (400, "invalid_account_id"))
        self.assertEqual(engine.requests, [])

    def test_invalid_mode_and_timeout_rejected(self) -> None:
        app, engine = build_app()
        headers = {SECRET_HEADER: "top-secret"}
        status, payload = app.handle_request(
            "POST",
            app_module.SOLVE_PATH,
            headers,
            b'{"url":"https://example.com/x","account_id":"acc-1","mode":"yolo"}',
        )
        self.assertEqual((status, payload["error"]), (400, "invalid_mode"))
        status, payload = app.handle_request(
            "POST",
            app_module.SOLVE_PATH,
            headers,
            b'{"url":"https://example.com/x","account_id":"acc-1","browser_timeout":1}',
        )
        self.assertEqual((status, payload["error"]), (400, "invalid_browser_timeout"))
        self.assertEqual(engine.requests, [])

    def test_engine_failure_maps_to_500(self) -> None:
        class BoomEngine:
            async def solve(self, req: SolveRequest) -> SolveResult:
                raise RuntimeError("boom")

        app, _ = build_app(engine=BoomEngine())  # type: ignore[arg-type]
        headers = {SECRET_HEADER: "top-secret"}
        body = b'{"url":"https://example.com/x","account_id":"acc-1"}'
        status, payload = app.handle_request(
            "POST", app_module.SOLVE_PATH, headers, body
        )
        self.assertEqual((status, payload["error"]), (500, "solver_failed"))

    def test_wsgi_adapter_round_trip(self) -> None:
        app, _ = build_app()
        environ = {
            "REQUEST_METHOD": "GET",
            "PATH_INFO": "/health",
        }
        captured: dict[str, object] = {}

        def start_response(status: str, headers: list[tuple[str, str]]) -> None:
            captured["status"] = status
            captured["headers"] = headers

        body = b"".join(app(environ, start_response))
        self.assertEqual(captured["status"], "200 OK")
        self.assertIn(b'"service"', body)

    def test_wsgi_rejects_oversized_body_with_413(self) -> None:
        app, engine = build_app()
        oversized = app_module._MAX_BODY_BYTES + 1
        environ = {
            "REQUEST_METHOD": "POST",
            "PATH_INFO": app_module.SOLVE_PATH,
            "CONTENT_LENGTH": str(oversized),
            "wsgi.input": io.BytesIO(b"x" * oversized),
        }
        captured: dict[str, object] = {}

        def start_response(status: str, headers: list[tuple[str, str]]) -> None:
            captured["status"] = status

        body = b"".join(app(environ, start_response))
        self.assertEqual(captured["status"], "413 Payload Too Large")
        self.assertEqual(
            json.loads(body), {"ok": False, "error": "payload_too_large"}
        )
        self.assertEqual(engine.requests, [])

    def test_health_stays_responsive_while_solve_blocks(self) -> None:
        started = threading.Event()
        release = threading.Event()

        class BlockingEngine:
            def solve(self, req: SolveRequest) -> SolveResult:
                started.set()
                release.wait(timeout=5.0)
                return SolveResult(
                    success=True,
                    status="solved",
                    cookies_patch={"cna": "ok"},
                    message="solved",
                )

        app, _ = build_app(engine=BlockingEngine())  # type: ignore[arg-type]
        server = app_module.make_server(LOOPBACK_HOST, 0, app)
        self.assertIsInstance(server, app_module._ThreadingWSGIServer)
        server_thread = threading.Thread(target=server.serve_forever, daemon=True)
        server_thread.start()
        try:
            port = server.server_port
            solve_result: dict[str, object] = {}

            def post_solve() -> None:
                conn = http.client.HTTPConnection(LOOPBACK_HOST, port, timeout=5.0)
                try:
                    conn.request(
                        "POST",
                        app_module.SOLVE_PATH,
                        body=b'{"url":"https://example.com/x","account_id":"acc-1"}',
                        headers={SECRET_HEADER: "top-secret"},
                    )
                    response = conn.getresponse()
                    solve_result["status"] = response.status
                    response.read()
                finally:
                    conn.close()

            solve_thread = threading.Thread(target=post_solve, daemon=True)
            solve_thread.start()
            self.assertTrue(started.wait(timeout=2.0))

            begun = time.monotonic()
            health_conn = http.client.HTTPConnection(LOOPBACK_HOST, port, timeout=2.0)
            try:
                health_conn.request("GET", app_module.HEALTH_PATH)
                health_response = health_conn.getresponse()
                health_body = health_response.read()
            finally:
                health_conn.close()
            elapsed = time.monotonic() - begun
            self.assertEqual(health_response.status, 200)
            self.assertIn(b'"service"', health_body)
            self.assertLess(elapsed, 1.0)

            release.set()
            solve_thread.join(timeout=5.0)
            self.assertEqual(solve_result.get("status"), 200)
        finally:
            release.set()
            server.shutdown()
            server.server_close()
            server_thread.join(timeout=5.0)

    def test_cross_event_loop_reuse_and_auto_timeout_release(self) -> None:
        class SlowDriver:
            def solve(self, url: str, account_id: str, show_browser: bool = False) -> dict[str, str]:
                time.sleep(0.25)
                return {"c": "1"}

        class OkDriver:
            def solve(self, url: str, account_id: str, show_browser: bool = False) -> dict[str, str]:
                return {"token": "ok"}

        engine = SliderSolverEngine(
            make_config(),
            playwright_driver=OkDriver(),
        )
        req = SolveRequest(url="https://example.com/x", account_id="acc-loop", mode="auto")
        r1 = asyncio.run(engine.solve(req))
        r2 = asyncio.run(engine.solve(req))
        self.assertTrue(r1.success and r2.success)

        slow_engine = SliderSolverEngine(
            make_config(max_auto_retries=5),
            playwright_driver=SlowDriver(),
        )
        slow_req = SolveRequest(
            url="https://example.com/x",
            account_id="acc-timeout",
            mode="auto",
            browser_timeout=0.05,
        )
        r_slow = asyncio.run(slow_engine.solve(slow_req))
        self.assertEqual((r_slow.success, r_slow.status), (False, "failed"))
        # 锁已被可靠释放，后续同账号请求不会误报 account_busy
        r_next = asyncio.run(slow_engine.solve(slow_req))
        self.assertNotEqual(r_next.message, "account_busy")

    def test_manual_opener_consuming_budget_caps_poll_time(self) -> None:
        class SlowOpenManual:
            def __init__(self) -> None:
                self.poll_calls = 0
                self.closed: list[str] = []

            def open(self, url: str, account_id: str) -> None:
                time.sleep(0.18)

            def poll(self, account_id: str) -> None:
                self.poll_calls += 1
                time.sleep(0.05)
                return None

            def close(self, account_id: str) -> None:
                self.closed.append(account_id)

        manual = SlowOpenManual()
        engine = SliderSolverEngine(make_config(), manual_driver=manual)
        started = time.monotonic()
        result = asyncio.run(
            engine.solve(
                SolveRequest(
                    url="https://example.com/slow-open",
                    account_id="acc-slow-open",
                    browser_timeout=0.30,
                    mode="manual_fallback",
                )
            )
        )
        elapsed = time.monotonic() - started
        self.assertEqual(result.status, "timeout")
        self.assertIn("acc-slow-open", manual.closed)
        self.assertLess(elapsed, 0.50)


if __name__ == "__main__":
    unittest.main()
