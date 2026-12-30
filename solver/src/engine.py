"""Two-phase slider captcha state machine for the Windows-native solver.

The engine is deliberately dependency-free: Playwright, DrissionPage and the
visible-browser manual driver are all injected, so the core concurrency rules
(account mutex, cooldown, failure breaker, non-blocking dispatch, manual
take-over and timeout cleanup) can be unit-tested offline with fake drivers and
a controllable clock.

Contract (see ``docs/plans/2026-12-20-xianyu-hub-architecture-draft.md``):
``solve`` returns ``{success, status, cookies_patch?, message}`` where status is
one of ``solved`` / ``need_manual`` / ``timeout`` / ``failed``. Logs and return
values never contain the secret, the punish URL or filesystem paths.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import math
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Literal, Mapping, Protocol

from config import SolverConfig

logger = logging.getLogger("xianyu.solver.engine")

SolveStatus = Literal["solved", "need_manual", "timeout", "failed"]
SolveMode = Literal["auto", "manual_fallback"]

DEFAULT_BROWSER_TIMEOUT = 60.0
MANUAL_POLL_INTERVAL = 0.25
_VALID_MODES = ("auto", "manual_fallback")
_MAX_MESSAGE_LEN = 200

CookiesPatch = dict[str, str]
Clock = Callable[[], float]


class SliderDriver(Protocol):
    """Synchronous auto driver (Playwright / DrissionPage)."""

    def solve(
        self,
        url: str,
        account_id: str,
        show_browser: bool = False,
    ) -> Mapping[str, Any] | None:
        ...


class ManualDriver(Protocol):
    """Visible-desktop browser driver driven by a human."""

    def open(self, url: str, account_id: str) -> None:
        ...

    def poll(self, account_id: str) -> Mapping[str, Any] | None:
        ...

    def close(self, account_id: str) -> None:
        ...


@dataclass(frozen=True, slots=True)
class SolveRequest:
    url: str
    account_id: str
    browser_timeout: float = DEFAULT_BROWSER_TIMEOUT
    mode: SolveMode = "auto"


@dataclass(frozen=True, slots=True)
class SolveResult:
    success: bool
    status: SolveStatus
    cookies_patch: CookiesPatch | None = None
    message: str = ""

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "success": self.success,
            "status": self.status,
            "message": self.message,
        }
        if self.cookies_patch is not None:
            payload["cookies_patch"] = dict(self.cookies_patch)
        return payload


@dataclass(frozen=True, slots=True)
class _ManualOutcome:
    cookies: CookiesPatch | None
    timed_out: bool
    error: bool = False


@dataclass(slots=True)
class _AccountState:
    lock: threading.Lock = field(default_factory=threading.Lock)
    busy: bool = False
    consecutive_failures: int = 0
    cooldown_until: float = 0.0


class SliderSolverEngine:
    """Account-scoped, two-phase slider solver.

    ``playwright_driver`` and ``drission_driver`` expose
    ``solve(url, account_id, show_browser=False)``. ``manual_driver`` exposes
    ``open`` / ``poll`` / ``close`` so a stuck visible browser can always be
    closed on timeout. ``clock`` is a monotonic callable used for cooldown and
    timeout bookkeeping; ``notifier`` may be sync or async.
    """

    def __init__(
        self,
        config: SolverConfig,
        *,
        playwright_driver: SliderDriver | None = None,
        drission_driver: SliderDriver | None = None,
        manual_driver: ManualDriver | None = None,
        notifier: Callable[[str], Any] | None = None,
        clock: Clock | None = None,
    ) -> None:
        self._config = config
        self._playwright = playwright_driver
        self._drission = drission_driver
        self._manual = manual_driver
        self._notifier = notifier
        self._clock = clock
        self._states: dict[str, _AccountState] = {}
        self._states_lock = threading.Lock()

    # ------------------------------------------------------------------ public
    async def solve(self, req: SolveRequest) -> SolveResult:
        url = getattr(req, "url", "")
        account_id = getattr(req, "account_id", "")
        mode = getattr(req, "mode", "auto")
        if not isinstance(url, str) or not url.strip():
            return _failure("invalid_request")
        if not isinstance(account_id, str) or not account_id.strip():
            return _failure("invalid_request")
        if mode not in _VALID_MODES:
            return _failure("invalid_mode")
        browser_timeout = self._resolve_timeout(getattr(req, "browser_timeout", None))

        state = self._state_for(account_id)
        if not state.lock.acquire(blocking=False):
            return _failure("account_busy")

        state.busy = True
        try:
            return await self._solve_locked(
                state, account_id, url, mode, browser_timeout
            )
        except asyncio.CancelledError:
            raise
        except Exception:  # pragma: no cover - defensive, never leak details
            logger.exception("slider engine internal error for account=%s", account_id)
            return _failure("internal_error")
        finally:
            state.busy = False
            state.lock.release()

    async def aclose(self) -> None:
        """Best-effort cleanup of idle account states without breaking in-flight locks."""

        with self._states_lock:
            for account_id, state in list(self._states.items()):
                if state.lock.locked():
                    continue
                del self._states[account_id]

    # --------------------------------------------------------------- internals
    def _state_for(self, account_id: str) -> _AccountState:
        with self._states_lock:
            state = self._states.get(account_id)
            if state is None:
                state = _AccountState()
                self._states[account_id] = state
            return state

    def _resolve_timeout(self, raw: Any) -> float:
        if isinstance(raw, bool) or not isinstance(raw, (int, float)):
            return DEFAULT_BROWSER_TIMEOUT
        value = float(raw)
        if not math.isfinite(value) or value <= 0:
            return DEFAULT_BROWSER_TIMEOUT
        return value

    def _now(self) -> float:
        clock = self._clock
        if clock is None:
            return time.monotonic()
        if callable(clock):
            return float(clock())
        monotonic = getattr(clock, "monotonic", None)
        if callable(monotonic):
            return float(monotonic())
        return time.monotonic()

    def _breaker_open(self, state: _AccountState) -> bool:
        return state.consecutive_failures > max(0, self._config.max_auto_retries)

    def _in_cooldown(self, state: _AccountState, now: float) -> bool:
        return state.consecutive_failures > 0 and now < state.cooldown_until

    def _record_failure(self, state: _AccountState, now: float) -> None:
        state.consecutive_failures += 1
        cooldown = max(0, int(self._config.cooldown_sec))
        state.cooldown_until = now + cooldown

    def _record_success(self, state: _AccountState) -> None:
        state.consecutive_failures = 0
        state.cooldown_until = 0.0

    async def _solve_locked(
        self,
        state: _AccountState,
        account_id: str,
        url: str,
        mode: str,
        browser_timeout: float,
    ) -> SolveResult:
        now = self._now()
        if self._in_cooldown(state, now):
            return _failure("cooldown")
        deadline = now + browser_timeout

        breaker_open = self._breaker_open(state)
        if mode == "auto":
            if breaker_open:
                logger.warning("auto phase breaker open for account=%s", account_id)
                return _failure("circuit_open")
            cookies = await self._run_auto_phase(
                url, account_id, browser_timeout, deadline=deadline
            )
            if cookies is not None:
                self._record_success(state)
                return _success(cookies)
            self._record_failure(state, self._now())
            return _failure("auto_failed")

        auto_ran = False
        if not breaker_open:
            auto_ran = self._playwright is not None or self._drission is not None
            cookies = await self._run_auto_phase(
                url, account_id, browser_timeout, deadline=deadline
            )
            if cookies is not None:
                self._record_success(state)
                return _success(cookies)

        if self._manual is None:
            self._record_failure(state, self._now())
            return SolveResult(
                success=False,
                status="need_manual",
                message="manual_driver_unavailable",
            )

        await self._notify_manual(account_id)
        outcome = await self._run_manual_phase(
            url,
            account_id,
            browser_timeout,
            deadline=deadline,
            initial_remaining=(deadline - now) if not auto_ran else None,
        )

        if outcome.cookies is not None:
            self._record_success(state)
            return _success(outcome.cookies)

        self._record_failure(state, self._now())
        if outcome.timed_out:
            return SolveResult(
                success=False,
                status="timeout",
                message="manual_timeout",
            )
        if outcome.error:
            return _failure("manual_failed")
        return SolveResult(
            success=False,
            status="need_manual",
            message="manual_incomplete",
        )

    async def _run_auto_phase(
        self,
        url: str,
        account_id: str,
        browser_timeout: float = DEFAULT_BROWSER_TIMEOUT,
        *,
        deadline: float | None = None,
    ) -> CookiesPatch | None:
        if self._playwright is None and self._drission is None:
            return None
        if deadline is None:
            deadline = self._now() + browser_timeout
        cookies = await self._invoke_sync_driver(
            self._playwright, url, account_id, browser_timeout, deadline=deadline
        )
        if cookies is not None:
            logger.info("playwright solved account=%s", account_id)
            return cookies
        if self._drission is None:
            return None
        if deadline - self._now() <= 0:
            logger.warning("auto phase budget exhausted account=%s", account_id)
            return None
        logger.warning("playwright failed, falling back to drission account=%s", account_id)
        cookies = await self._invoke_sync_driver(
            self._drission, url, account_id, browser_timeout, deadline=deadline
        )
        if cookies is not None:
            logger.info("drission solved account=%s", account_id)
            return cookies
        return None

    async def _invoke_sync_driver(
        self,
        driver: SliderDriver | None,
        url: str,
        account_id: str,
        browser_timeout: float = DEFAULT_BROWSER_TIMEOUT,
        *,
        deadline: float | None = None,
    ) -> CookiesPatch | None:
        if driver is None:
            return None
        method = getattr(driver, "solve", None)
        if not callable(method):
            return None
        if deadline is None:
            deadline = self._now() + browser_timeout

        remaining = deadline - self._now()
        if remaining <= 0:
            return None

        try:
            if inspect.iscoroutinefunction(method):
                raw = await asyncio.wait_for(
                    method(url, account_id, show_browser=False),
                    timeout=remaining,
                )
            else:
                loop = asyncio.get_running_loop()
                raw = await asyncio.wait_for(
                    loop.run_in_executor(
                        None, lambda: method(url, account_id, show_browser=False)
                    ),
                    timeout=remaining,
                )
                if inspect.isawaitable(raw):
                    remaining = deadline - self._now()
                    if remaining <= 0:
                        return None
                    raw = await asyncio.wait_for(raw, timeout=remaining)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning(
                "auto driver error account=%s type=%s", account_id, type(exc).__name__
            )
            return None
        return _normalize_cookies(raw)

    async def _run_manual_phase(
        self,
        url: str,
        account_id: str,
        browser_timeout: float,
        *,
        deadline: float | None = None,
        initial_remaining: float | None = None,
    ) -> _ManualOutcome:
        driver = self._manual
        if driver is None:  # pragma: no cover - guarded by caller
            return _ManualOutcome(None, False, True)
        if deadline is None:
            deadline = self._now() + browser_timeout

        attempted_open = False
        try:
            opener = getattr(driver, "open", None)
            if not callable(opener):
                return _ManualOutcome(None, False, True)

            attempted_open = True
            remaining = (
                initial_remaining
                if initial_remaining is not None
                else deadline - self._now()
            )
            if remaining <= 0:
                return _ManualOutcome(None, True)
            open_wall_start = time.monotonic()
            try:
                await asyncio.wait_for(
                    self._call_blocking(opener, url, account_id),
                    timeout=remaining,
                )
            except asyncio.TimeoutError:
                return _ManualOutcome(None, True)
            open_elapsed = max(0.0, time.monotonic() - open_wall_start)

            poller = getattr(driver, "poll", None)
            if not callable(poller):
                return _ManualOutcome(None, False, True)

            poll_budget = (
                max(0.0, remaining - open_elapsed)
                if initial_remaining is not None
                else deadline - self._now()
            )
            if poll_budget <= 0:
                return _ManualOutcome(None, True)

            async def _poll_loop() -> _ManualOutcome:
                first_poll = True
                while True:
                    if first_poll and initial_remaining is not None:
                        step_remaining = poll_budget
                        first_poll = False
                    else:
                        first_poll = False
                        step_remaining = deadline - self._now()
                        if step_remaining <= 0:
                            return _ManualOutcome(None, True)
                    try:
                        raw = await asyncio.wait_for(
                            self._call_blocking(poller, account_id),
                            timeout=step_remaining,
                        )
                    except asyncio.TimeoutError:
                        return _ManualOutcome(None, True)
                    cookies = _normalize_cookies(raw)
                    if cookies is not None:
                        return _ManualOutcome(cookies, False)
                    after_remaining = deadline - self._now()
                    if after_remaining <= 0:
                        return _ManualOutcome(None, True)
                    await asyncio.sleep(min(MANUAL_POLL_INTERVAL, after_remaining))

            try:
                return await asyncio.wait_for(_poll_loop(), timeout=poll_budget)
            except asyncio.TimeoutError:
                return _ManualOutcome(None, True)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning(
                    "manual poll error account=%s type=%s",
                    account_id,
                    type(exc).__name__,
                )
                return _ManualOutcome(None, False, True)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning(
                "manual open error account=%s type=%s",
                account_id,
                type(exc).__name__,
            )
            return _ManualOutcome(None, False, True)
        finally:
            if attempted_open:
                try:
                    await self._close_manual(account_id)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    pass

    async def _close_manual(self, account_id: str) -> None:
        driver = self._manual
        if driver is None:  # pragma: no cover - defensive
            return
        closer = getattr(driver, "close", None)
        if not callable(closer):
            return
        try:
            close_task = asyncio.ensure_future(
                self._call_blocking(closer, account_id)
            )
        except Exception as exc:
            logger.warning(
                "manual close error account=%s type=%s",
                account_id,
                type(exc).__name__,
            )
            return
        try:
            await asyncio.shield(close_task)
        except asyncio.CancelledError:
            try:
                await close_task
            except Exception:
                pass
            raise
        except Exception as exc:
            logger.warning(
                "manual close error account=%s type=%s",
                account_id,
                type(exc).__name__,
            )

    async def _call_blocking(self, func: Callable[..., Any], *args: Any) -> Any:
        if inspect.iscoroutinefunction(func):
            return await func(*args)
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(None, lambda: func(*args))
        if inspect.isawaitable(result):
            return await result
        return result

    async def _notify_manual(self, account_id: str) -> None:
        notifier = self._notifier
        if notifier is None:
            return
        message = (
            f"滑块验证需要人工接管（账号：{account_id}），"
            "请在桌面浏览器完成验证，超时将自动关闭窗口。"
        )
        try:
            result = notifier(message)
            if inspect.isawaitable(result):
                await result
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning(
                "manual notify failed account=%s type=%s",
                account_id,
                type(exc).__name__,
            )


def _normalize_cookies(raw: Any) -> CookiesPatch | None:
    """Coerce common driver cookie payloads into a ``dict[str, str]`` patch."""

    if raw is None:
        return None

    if not isinstance(raw, Mapping):
        nested = getattr(raw, "cookies", None)
        if isinstance(nested, Mapping):
            raw = nested

    if isinstance(raw, Mapping):
        if not raw:
            return None
        try:
            return {str(key): str(value) for key, value in raw.items()}
        except Exception:
            return None

    if isinstance(raw, (list, tuple)):
        patch: CookiesPatch = {}
        for item in raw:
            if not isinstance(item, Mapping):
                continue
            name = item.get("name")
            value = item.get("value")
            if name is None or value is None:
                continue
            patch[str(name)] = str(value)
        return patch or None

    return None


def _success(cookies: CookiesPatch) -> SolveResult:
    return SolveResult(
        success=True,
        status="solved",
        cookies_patch=cookies,
        message="solved",
    )


def _failure(message: str) -> SolveResult:
    return SolveResult(
        success=False,
        status="failed",
        message=message[:_MAX_MESSAGE_LEN],
    )
