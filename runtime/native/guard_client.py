#!/usr/bin/env python3
"""Zero-dependency risk guard client for the ai-goofish monitor sidecar."""

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

RISK_CODE_RE = re.compile(r"(RGV587|FAIL_SYS_USER_VALIDATE|x5sec)", re.IGNORECASE)
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
DEFAULT_HUB_URL = "http://127.0.0.1:18780"
DEFAULT_EGRESS_ID = "egress-monitor-default"
MAX_RESPONSE_BYTES = 65536


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def validate_loopback_hub_url(url):
    parsed = urllib.parse.urlsplit(str(url or ""))
    if parsed.scheme not in ("http", "https"):
        raise ValueError("hub_url must be loopback")
    if parsed.hostname not in LOOPBACK_HOSTS:
        raise ValueError("hub_url must be loopback")
    return url


def _build_opener():
    return urllib.request.build_opener(_NoRedirectHandler())


def _normalize_action(action):
    return "list" if str(action or "").strip().lower() == "list" else "detail"


def detect_risk_code(text):
    if not text:
        return None
    match = RISK_CODE_RE.search(str(text))
    return match.group(0) if match else None


def _timeout_value(timeout_sec):
    try:
        value = float(timeout_sec)
        return value if value > 0 else 3.0
    except (TypeError, ValueError):
        return 3.0


def _parse_json_body(raw):
    if not raw:
        return None
    try:
        return json.loads(raw.decode("utf-8", errors="replace"))
    except (ValueError, UnicodeDecodeError):
        return None


def check_permit(
    hub_url=DEFAULT_HUB_URL,
    egress_id=DEFAULT_EGRESS_ID,
    action="detail",
    timeout_sec=3.0,
):
    try:
        validate_loopback_hub_url(hub_url)
    except ValueError:
        return {
            "allowed": False,
            "reason": "HUB_UNREACHABLE_FAIL_CLOSED",
            "retry_after_sec": 600,
        }

    normalized_action = _normalize_action(action)
    query = urllib.parse.urlencode(
        {"egress_id": str(egress_id or DEFAULT_EGRESS_ID), "action": normalized_action}
    )
    url = "%s/api/v1/guard/permit?%s" % (str(hub_url).rstrip("/"), query)
    request = urllib.request.Request(url, method="GET", headers={"Accept": "application/json"})

    try:
        with _build_opener().open(request, timeout=_timeout_value(timeout_sec)) as response:
            status = getattr(response, "status", response.getcode())
            body = _parse_json_body(response.read(MAX_RESPONSE_BYTES + 1)[:MAX_RESPONSE_BYTES])
    except urllib.error.HTTPError as error:
        if error.code == 429:
            raw_err = error.read(MAX_RESPONSE_BYTES + 1)[:MAX_RESPONSE_BYTES] if hasattr(error, "read") else b""
            body = _parse_json_body(raw_err)
            data = body if isinstance(body, dict) else {}
            error_obj = data.get("error") if isinstance(data.get("error"), dict) else None
            payload = data.get("data") if isinstance(data.get("data"), dict) else error_obj or data
            remaining = data.get("retry_after_sec")
            if remaining is None and error_obj is not None:
                remaining = error_obj.get("retry_after_sec")
            if remaining is None and isinstance(payload, dict):
                remaining = payload.get("retry_after_sec")
            reason = payload.get("reason") if isinstance(payload, dict) else None
            if not isinstance(reason, str) or not reason:
                reason = data.get("reason") if isinstance(data.get("reason"), str) and data.get("reason") else "BLOCKED"
            return {
                "allowed": False,
                "reason": reason,
                "retry_after_sec": remaining if remaining is not None else 600,
                "http_status": 429,
            }
        return {
            "allowed": False,
            "reason": "HUB_UNREACHABLE_FAIL_CLOSED",
            "retry_after_sec": 600,
        }
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        return {
            "allowed": False,
            "reason": "HUB_UNREACHABLE_FAIL_CLOSED",
            "retry_after_sec": 600,
        }

    if status == 200 and isinstance(body, dict):
        data = body.get("data") if isinstance(body.get("data"), dict) else body
        if isinstance(data, dict) and data.get("allowed") is True:
            return {
                "allowed": True,
                "suggested_delay_ms": data.get("suggested_delay_ms"),
                "remaining_detail_today": data.get("remaining_detail_today"),
            }

    return {
        "allowed": False,
        "reason": "HUB_UNREACHABLE_FAIL_CLOSED",
        "retry_after_sec": 600,
    }


def report_outcome(
    hub_url=DEFAULT_HUB_URL,
    egress_id=DEFAULT_EGRESS_ID,
    source="ai_goofish_monitor",
    action="detail",
    outcome="success",
    risk_code=None,
    agent_token="",
    timeout_sec=3.0,
):
    try:
        validate_loopback_hub_url(hub_url)
    except ValueError:
        return {"ok": False, "status": 0, "data": {"reason": "hub_url must be loopback"}}

    payload = {
        "egress_id": str(egress_id or DEFAULT_EGRESS_ID),
        "source": str(source or "ai_goofish_monitor"),
        "action": _normalize_action(action),
        "outcome": str(outcome or "success"),
        "risk_code": risk_code,
    }
    url = "%s/api/v1/guard/report" % str(hub_url).rstrip("/")
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if agent_token:
        headers["Authorization"] = "Bearer %s" % agent_token
    raw = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(url, data=raw, method="POST", headers=headers)

    try:
        with _build_opener().open(request, timeout=_timeout_value(timeout_sec)) as response:
            status = getattr(response, "status", response.getcode())
            data = _parse_json_body(response.read(MAX_RESPONSE_BYTES + 1)[:MAX_RESPONSE_BYTES])
            return {"ok": 200 <= int(status) < 300, "status": int(status), "data": data}
    except urllib.error.HTTPError as error:
        raw_err = error.read(MAX_RESPONSE_BYTES + 1)[:MAX_RESPONSE_BYTES] if hasattr(error, "read") else b""
        data = _parse_json_body(raw_err)
        return {"ok": False, "status": int(error.code), "data": data}
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as error:
        return {"ok": False, "status": 0, "data": {"reason": str(error)}}


def _cmd_check(args):
    result = check_permit(
        hub_url=args.hub_url,
        egress_id=args.egress_id,
        action=args.action,
        timeout_sec=args.timeout,
    )
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result.get("allowed") is True else 2


def _cmd_report(args):
    token = os.environ.get("XIANYU_HUB_AGENT_TOKEN", "")
    result = report_outcome(
        hub_url=args.hub_url,
        egress_id=args.egress_id,
        source=args.source,
        action=args.action,
        outcome=args.outcome,
        risk_code=args.risk_code,
        agent_token=token,
        timeout_sec=args.timeout,
    )
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result.get("ok") is True else 1


def build_parser():
    parser = argparse.ArgumentParser(description="Xianyu risk guard client")
    subparsers = parser.add_subparsers(dest="command", required=True)

    check_parser = subparsers.add_parser("check", help="Check egress permit before action")
    check_parser.add_argument("--hub-url", default=DEFAULT_HUB_URL)
    check_parser.add_argument("--egress-id", default=DEFAULT_EGRESS_ID)
    check_parser.add_argument("--action", choices=["detail", "list"], default="detail")
    check_parser.add_argument("--timeout", type=float, default=3.0)
    check_parser.set_defaults(handler=_cmd_check)

    report_parser = subparsers.add_parser("report", help="Report action outcome")
    report_parser.add_argument("--hub-url", default=DEFAULT_HUB_URL)
    report_parser.add_argument("--egress-id", default=DEFAULT_EGRESS_ID)
    report_parser.add_argument("--source", default="ai_goofish_monitor")
    report_parser.add_argument("--action", choices=["detail", "list"], default="detail")
    report_parser.add_argument("--outcome", default="success")
    report_parser.add_argument("--risk-code", default=None)
    report_parser.add_argument("--timeout", type=float, default=3.0)
    report_parser.set_defaults(handler=_cmd_report)
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.handler(args)


if __name__ == "__main__":
    sys.exit(main())
