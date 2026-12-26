"""Loopback-only configuration for the standalone slider solver.

The solver must never leave the Windows native side and must never listen on a
public interface. ``load_solver_config`` therefore hard-rejects any host other
than ``127.0.0.1`` (including ``localhost`` / ``::1`` which would still resolve
to a non-IPv4 binding and complicate the loopback contract).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Mapping

LOOPBACK_HOST = "127.0.0.1"
DEFAULT_PORT = 18781
DEFAULT_COOLDOWN_SEC = 180
DEFAULT_MAX_AUTO_RETRIES = 2

_PORT_MIN = 1
_PORT_MAX = 65535


class SolverConfigError(ValueError):
    """Raised when solver configuration violates the loopback/contract rules."""


@dataclass(frozen=True, slots=True)
class SolverConfig:
    host: str
    port: int
    secret: str = field(repr=False)
    cooldown_sec: int
    max_auto_retries: int
    notify_webhook: str = ""

    @property
    def base_url(self) -> str:
        return f"http://{self.host}:{self.port}"

    def __repr__(self) -> str:  # pragma: no cover - defensive redaction
        return (
            "SolverConfig("
            f"host={self.host!r}, port={self.port}, "
            f"cooldown_sec={self.cooldown_sec}, "
            f"max_auto_retries={self.max_auto_retries}, "
            f"secret=<redacted>, notify_webhook={'<set>' if self.notify_webhook else ''}"
            ")"
        )


def _read_env(env: Mapping[str, str], key: str, default: str) -> str:
    value = env.get(key)
    if value is None:
        return default
    return value.strip()


def _parse_int(raw: str, key: str, *, minimum: int, maximum: int | None = None) -> int:
    try:
        value = int(raw)
    except (TypeError, ValueError) as exc:
        raise SolverConfigError(f"{key} must be an integer") from exc
    if maximum is None:
        if value < minimum:
            raise SolverConfigError(f"{key} must be >= {minimum}")
    elif not minimum <= value <= maximum:
        raise SolverConfigError(f"{key} must be within {minimum}..{maximum}")
    return value


def load_solver_config(env: Mapping[str, str] | None = None) -> SolverConfig:
    """Load and validate solver configuration from ``env``.

    ``env`` defaults to ``os.environ`` but is injectable for tests. Only the
    loopback IPv4 host is accepted; ``0.0.0.0``, ``localhost`` and ``::1`` are
    rejected explicitly so the service cannot be exposed beyond the machine.
    """

    if env is None:
        import os

        env = os.environ

    host = _read_env(env, "XY_SOLVER_HOST", LOOPBACK_HOST)
    if host != LOOPBACK_HOST:
        raise SolverConfigError(
            f"XY_SOLVER_HOST must be {LOOPBACK_HOST}, got {host!r}"
        )

    port = _parse_int(
        _read_env(env, "XY_SOLVER_PORT", str(DEFAULT_PORT)),
        "XY_SOLVER_PORT",
        minimum=_PORT_MIN,
        maximum=_PORT_MAX,
    )
    cooldown_sec = _parse_int(
        _read_env(env, "XY_SOLVER_COOLDOWN_SEC", str(DEFAULT_COOLDOWN_SEC)),
        "XY_SOLVER_COOLDOWN_SEC",
        minimum=0,
    )
    max_auto_retries = _parse_int(
        _read_env(env, "XY_SOLVER_MAX_AUTO_RETRIES", str(DEFAULT_MAX_AUTO_RETRIES)),
        "XY_SOLVER_MAX_AUTO_RETRIES",
        minimum=0,
    )

    secret = _read_env(env, "XY_SLIDER_REMOTE_SECRET", "")
    notify_webhook = _read_env(env, "XY_SOLVER_NOTIFY_WEBHOOK", "")

    return SolverConfig(
        host=host,
        port=port,
        secret=secret,
        cooldown_sec=cooldown_sec,
        max_auto_retries=max_auto_retries,
        notify_webhook=notify_webhook,
    )
