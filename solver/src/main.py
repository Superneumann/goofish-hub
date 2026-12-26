"""Entrypoint for the Windows-native slider solver.

The process refuses to start unless it is bound to the loopback IPv4 address,
so a stray environment variable can never expose the solver or a VNC/noVNC port
beyond the local machine.
"""

from __future__ import annotations

import logging
import sys
from typing import Sequence

from app import create_app, make_loopback_server
from config import (
    LOOPBACK_HOST,
    SolverConfig,
    SolverConfigError,
    load_solver_config,
)
from engine import SliderSolverEngine

logger = logging.getLogger("xianyu.solver.main")


def ensure_loopback(config: SolverConfig) -> None:
    """Reject any configuration that is not strictly loopback IPv4."""

    if config.host != LOOPBACK_HOST:
        raise SolverConfigError(
            f"solver must bind {LOOPBACK_HOST}, got {config.host!r}"
        )


def build_engine(config: SolverConfig) -> SliderSolverEngine:
    """Construct the engine with the default (driver-free) wiring."""

    return SliderSolverEngine(config)


def main(argv: Sequence[str] | None = None) -> int:
    del argv
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    try:
        config = load_solver_config()
        ensure_loopback(config)
    except SolverConfigError as exc:
        logger.error("invalid solver configuration: %s", exc)
        return 2

    if not config.secret:
        logger.error("XY_SLIDER_REMOTE_SECRET is not configured; refusing to start")
        return 2

    engine = build_engine(config)
    app = create_app(config, engine)
    server = make_loopback_server(config, app)
    logger.info(
        "xianyu-slider-solver listening on http://%s:%s",
        config.host,
        config.port,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        logger.info("xianyu-slider-solver stopping")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
