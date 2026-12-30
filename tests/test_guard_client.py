import importlib.util
import json
import os
import subprocess
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GUARD_CLIENT_PATH = ROOT / "runtime" / "native" / "guard_client.py"


def _load_guard_client():
    spec = importlib.util.spec_from_file_location("guard_client", GUARD_CLIENT_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


guard_client = _load_guard_client()


class _MockHub:
    def __init__(self, handler):
        self.records = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def do_GET(self):
                outer.records.append({"method": "GET", "path": self.path, "headers": dict(self.headers)})
                handler(self, "GET")

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length else b""
                outer.records.append(
                    {
                        "method": "POST",
                        "path": self.path,
                        "headers": dict(self.headers),
                        "raw": raw,
                    }
                )
                handler(self, "POST")

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.base_url = "http://127.0.0.1:%d" % self.port
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, exc_type, exc, tb):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)


def _respond(handler, status, body_bytes, content_type="application/json"):
    handler.send_response(status)
    handler.send_header("Content-Type", content_type)
    handler.send_header("Content-Length", str(len(body_bytes)))
    handler.end_headers()
    handler.wfile.write(body_bytes)


def _unused_port():
    import socket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class GuardClientBehaviorTests(unittest.TestCase):
    def test_check_permit_allows_on_200(self):
        def handler(req, method):
            _respond(req, 200, json.dumps({"allowed": True, "data": {"allowed": True, "suggested_delay_ms": 50, "remaining_detail_today": 12}}).encode("utf-8"))

        with _MockHub(handler) as hub:
            result = guard_client.check_permit(hub_url=hub.base_url, egress_id="egress-test", action="detail")

        self.assertIs(result["allowed"], True)
        self.assertEqual(result["suggested_delay_ms"], 50)
        self.assertEqual(result["remaining_detail_today"], 12)
        self.assertIn("/api/v1/guard/permit", hub.records[0]["path"])
        self.assertIn("egress_id=egress-test", hub.records[0]["path"])

    def test_check_permit_blocks_on_429_cooldown(self):
        def handler(req, method):
            payload = {"allowed": False, "reason": "COOLDOWN_ACTIVE", "retry_after_sec": 3600}
            _respond(req, 429, json.dumps(payload).encode("utf-8"))

        with _MockHub(handler) as hub:
            result = guard_client.check_permit(hub_url=hub.base_url, egress_id="egress-test")

        self.assertIs(result["allowed"], False)
        self.assertEqual(result["reason"], "COOLDOWN_ACTIVE")
        self.assertEqual(result["retry_after_sec"], 3600)
        self.assertEqual(result["http_status"], 429)

    def test_check_permit_fail_closed_on_unreachable_port(self):
        port = _unused_port()
        result = guard_client.check_permit(hub_url="http://127.0.0.1:%d" % port, timeout_sec=0.3)
        self.assertIs(result["allowed"], False)
        self.assertEqual(result["reason"], "HUB_UNREACHABLE_FAIL_CLOSED")

    def test_check_permit_fail_closed_on_500(self):
        def handler(req, method):
            _respond(req, 500, json.dumps({"error": "boom"}).encode("utf-8"))

        with _MockHub(handler) as hub:
            result = guard_client.check_permit(hub_url=hub.base_url)

        self.assertIs(result["allowed"], False)
        self.assertEqual(result["reason"], "HUB_UNREACHABLE_FAIL_CLOSED")

    def test_check_permit_fail_closed_on_invalid_json(self):
        def handler(req, method):
            _respond(req, 200, b"not-json{")

        with _MockHub(handler) as hub:
            result = guard_client.check_permit(hub_url=hub.base_url)

        self.assertIs(result["allowed"], False)
        self.assertEqual(result["reason"], "HUB_UNREACHABLE_FAIL_CLOSED")

    def test_validate_loopback_hub_url_rejects_remote_and_bad_scheme(self):
        self.assertEqual(guard_client.validate_loopback_hub_url("http://127.0.0.1:18780"), "http://127.0.0.1:18780")
        self.assertEqual(guard_client.validate_loopback_hub_url("http://localhost:18780"), "http://localhost:18780")
        for bad in (
            "http://example.com:18780",
            "https://evil.test",
            "ftp://127.0.0.1:18780",
            "file:///etc/passwd",
            "127.0.0.1:18780",
            "",
        ):
            with self.subTest(url=bad):
                with self.assertRaises(ValueError):
                    guard_client.validate_loopback_hub_url(bad)

    def test_report_outcome_sends_snake_json_and_bearer(self):
        def handler(req, method):
            _respond(req, 200, json.dumps({"ok": True}).encode("utf-8"))

        with _MockHub(handler) as hub:
            result = guard_client.report_outcome(
                hub_url=hub.base_url,
                egress_id="egress-test",
                source="ai_goofish_monitor",
                action="detail",
                outcome="risk_code",
                risk_code="RGV587",
                agent_token="secret-token",
            )

        self.assertIs(result["ok"], True)
        self.assertEqual(result["status"], 200)
        record = hub.records[0]
        self.assertEqual(record["path"], "/api/v1/guard/report")
        self.assertEqual(record["headers"].get("Authorization"), "Bearer secret-token")
        payload = json.loads(record["raw"].decode("utf-8"))
        self.assertEqual(
            payload,
            {
                "egress_id": "egress-test",
                "source": "ai_goofish_monitor",
                "action": "detail",
                "outcome": "risk_code",
                "risk_code": "RGV587",
            },
        )

    def test_detect_risk_code(self):
        self.assertEqual(guard_client.detect_risk_code("error: rgv587 required"), "rgv587")
        self.assertEqual(
            guard_client.detect_risk_code("FAIL_SYS_USER_VALIDATE returned"),
            "FAIL_SYS_USER_VALIDATE",
        )
        self.assertEqual(guard_client.detect_risk_code("got x5sec challenge"), "x5sec")
        self.assertIsNone(guard_client.detect_risk_code("all good"))
        self.assertIsNone(guard_client.detect_risk_code(""))
        self.assertIsNone(guard_client.detect_risk_code(None))


class GuardClientCliTests(unittest.TestCase):
    def _run_cli(self, args, env=None):
        process_env = dict(os.environ)
        if env:
            process_env.update(env)
        return subprocess.run(
            [sys.executable, str(GUARD_CLIENT_PATH)] + args,
            capture_output=True,
            text=True,
            env=process_env,
            cwd=str(ROOT),
            timeout=30,
        )

    def test_cli_check_allow_exit_0(self):
        def handler(req, method):
            _respond(req, 200, json.dumps({"allowed": True}).encode("utf-8"))

        with _MockHub(handler) as hub:
            result = self._run_cli(["check", "--hub-url", hub.base_url, "--egress-id", "egress-cli", "--action", "list", "--timeout", "3"])

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIs(json.loads(result.stdout)["allowed"], True)

    def test_cli_check_block_exit_2(self):
        def handler(req, method):
            _respond(req, 429, json.dumps({"allowed": False, "reason": "COOLDOWN_ACTIVE", "retry_after_sec": 3600}).encode("utf-8"))

        with _MockHub(handler) as hub:
            result = self._run_cli(["check", "--hub-url", hub.base_url])

        self.assertEqual(result.returncode, 2, result.stderr)
        body = json.loads(result.stdout)
        self.assertIs(body["allowed"], False)
        self.assertEqual(body["reason"], "COOLDOWN_ACTIVE")

    def test_cli_check_unreachable_exit_2(self):
        port = _unused_port()
        result = self._run_cli(["check", "--hub-url", "http://127.0.0.1:%d" % port, "--timeout", "0.3"])
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(json.loads(result.stdout)["reason"], "HUB_UNREACHABLE_FAIL_CLOSED")

    def test_cli_report_uses_env_token_exit_0(self):
        def handler(req, method):
            _respond(req, 200, json.dumps({"ok": True}).encode("utf-8"))

        with _MockHub(handler) as hub:
            result = self._run_cli(
                [
                    "report",
                    "--hub-url",
                    hub.base_url,
                    "--egress-id",
                    "egress-cli",
                    "--action",
                    "detail",
                    "--outcome",
                    "success",
                    "--timeout",
                    "3",
                ],
                env={"XIANYU_HUB_AGENT_TOKEN": "cli-token"},
            )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIs(json.loads(result.stdout)["ok"], True)
        self.assertEqual(hub.records[0]["headers"].get("Authorization"), "Bearer cli-token")


if __name__ == "__main__":
    unittest.main()
