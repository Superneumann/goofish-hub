"""Constant-time secret verification for the slider solver."""

from __future__ import annotations

import hmac

SECRET_HEADER = "X-Slider-Secret"


def verify_secret(provided: str | None, expected: str) -> bool:
    """Return whether ``provided`` matches ``expected`` in constant time.

    An empty ``expected`` always rejects, even when ``provided`` is also empty:
    an unconfigured solver must never authenticate anyone.
    """

    if not expected:
        return False
    if not provided:
        return False
    return hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8"))
