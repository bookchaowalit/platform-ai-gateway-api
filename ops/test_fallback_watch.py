"""Tests for ops/fallback_watch.py (stdlib unittest): python3 -m unittest ops/test_fallback_watch.py"""
import io
import json
import os
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

sys.path.insert(0, os.path.dirname(__file__))
import fallback_watch as fw  # noqa: E402


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *_exc) -> None:
        return None


def fake_urlopen(status_body, sent):
    def opener(request, timeout=30):  # noqa: ARG001
        url = request.full_url
        if url.endswith("/api/ai/status"):
            sent.append(("status", request.get_header("Authorization"), request.get_header("User-agent")))
            return FakeResponse(json.dumps(status_body).encode())
        if "api.telegram.org" in url:
            sent.append(("telegram", request.data.decode()))
            return FakeResponse(b'{"ok": true}')
        raise AssertionError(url)
    return opener


ENV = {"GATEWAY_STATUS_TOKEN": "t0k", "TELEGRAM_BOT_TOKEN": "bot", "TELEGRAM_CHAT_ID": "42"}


class AlertText(unittest.TestCase):
    def test_no_alert_when_quiet(self):
        self.assertIsNone(fw.alert_text({"last_1h": 0, "last_24h": 5}))

    def test_alert_names_the_reason_in_thai(self):
        text = fw.alert_text({"last_1h": 3, "last_24h": 7, "last_at": "2026-11-29 14:00:00", "last_primary_error_class": "provider_auth"})
        assert text is not None
        self.assertIn("3 ครั้ง", text)
        self.assertIn("401/403", text)

    def test_failed_fallback_says_no_answer(self):
        text = fw.alert_text({"last_1h": 2, "last_1h_failed": 2, "last_primary_error_class": "network_error"}) or ""
        self.assertIn("🚨", text)
        self.assertIn("ไม่ได้คำตอบ", text)

    def test_redirects_are_not_followed(self):
        handler = fw._NoRedirect()
        self.assertIsNone(handler.redirect_request(None, None, 302, "Found", {}, "https://evil.example/"))

    def test_unknown_reason_is_shown_raw(self):
        self.assertIn("weird_class", fw.alert_text({"last_1h": 1, "last_primary_error_class": "weird_class"}) or "")


class Activity(unittest.TestCase):
    def run_activity(self, body):
        sent = []
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict(os.environ, ENV, clear=False), \
             mock.patch.object(fw._OPENER, "open", fake_urlopen(body, sent)), \
             redirect_stdout(out), redirect_stderr(err):
            rc = fw.activity()
        return rc, sent, out.getvalue() + err.getvalue()

    def test_quiet_hour_sends_nothing(self):
        rc, sent, _ = self.run_activity({"fallback_activity": {"last_1h": 0, "last_24h": 0}})
        self.assertEqual(rc, 0)
        self.assertEqual([s[0] for s in sent], ["status"])
        self.assertEqual(sent[0][1], "Bearer t0k")
        self.assertNotIn("urllib", sent[0][2].lower())  # monitor WAF 403s the default urllib UA

    def test_failover_sends_one_alert(self):
        rc, sent, output = self.run_activity({"fallback_activity": {"last_1h": 2, "last_24h": 2, "last_primary_error_class": "network_error"}})
        self.assertEqual(rc, 0)
        self.assertEqual([s[0] for s in sent], ["status", "telegram"])
        self.assertIn("chat_id=42", sent[1][1])
        self.assertNotIn("t0k", output)
        self.assertNotIn("bot", output.replace("alert sent", ""))

    def test_old_gateway_without_counters_fails_loudly(self):
        rc, _, output = self.run_activity({"configured": True})
        self.assertEqual(rc, 1)
        self.assertIn("no fallback_activity", output)

    def test_missing_token_fails(self):
        with mock.patch.dict(os.environ, {"GATEWAY_STATUS_TOKEN": ""}), redirect_stderr(io.StringIO()):
            self.assertEqual(fw.activity(), 1)


if __name__ == "__main__":
    unittest.main()
