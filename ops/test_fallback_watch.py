"""Tests for ops/fallback_watch.py (stdlib unittest): python3 -m unittest ops/test_fallback_watch.py"""
import datetime as dt
import http.client
import io
import json
import os
import sys
import unittest
import urllib.error
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

sys.path.insert(0, os.path.dirname(__file__))
import fallback_watch as fw  # noqa: E402

UTC = dt.timezone.utc
ENV = {"GATEWAY_STATUS_TOKEN": "t0k", "TELEGRAM_BOT_TOKEN": "bot", "TELEGRAM_CHAT_ID": "42"}
GROQ = {"configured": True, "name": "groq"}
OFF = {"configured": True, "fallback_provider": {"configured": False, "name": None, "base_url_configured": False}}
NOW = dt.datetime(2026, 11, 29, 14, 12, 30, tzinfo=UTC)


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *_exc) -> None:
        return None


def status_with(*events, last_24h=None):
    return {"fallback_provider": GROQ,
            "fallback_activity": {"last_1h": len(events), "last_24h": last_24h if last_24h is not None else len(events),
                                  "recent": [{"at": at, "primary_error_class": cls, "failed": failed} for at, cls, failed in events]}}


def fake_opener(routes, sent):
    def opener(request, timeout=60):
        sent.append(("timeout", timeout))
        url = request.full_url
        for suffix, reply in routes.items():
            if url.endswith(suffix):
                sent.append((suffix, request.get_header("Authorization"), request.get_header("User-agent"), request.get_method()))
                if isinstance(reply, Exception):
                    raise reply
                return FakeResponse(json.dumps(reply).encode())
        if "api.telegram.org" in url:
            sent.append(("telegram", request.data.decode()))
            return FakeResponse(b'{"ok": true}')
        raise AssertionError(url)
    return opener


def run(fn, routes, keep_timeouts=False, **kwargs):
    sent = []
    out = io.StringIO()
    with mock.patch.dict(os.environ, ENV, clear=False), \
         mock.patch.object(fw._OPENER, "open", fake_opener(routes, sent)), \
         redirect_stdout(out), redirect_stderr(out):
        rc = fn(**kwargs)
    return rc, (sent if keep_timeouts else [s for s in sent if s[0] != "timeout"]), out.getvalue()


class Window(unittest.TestCase):
    def test_window_starts_at_the_previous_slot(self):
        self.assertEqual(fw.window_start(dt.datetime(2026, 11, 29, 11, 15, tzinfo=UTC)), dt.datetime(2026, 11, 29, 10, 12, tzinfo=UTC))
        self.assertEqual(fw.window_start(dt.datetime(2026, 11, 29, 11, 5, tzinfo=UTC)), dt.datetime(2026, 11, 29, 9, 12, tzinfo=UTC))

    def test_a_late_run_does_not_leave_a_gap(self):
        # previous run 10:12 (on time), this run 11:17 (late): an event at 10:14 is still reported.
        now = dt.datetime(2026, 11, 29, 11, 17, tzinfo=UTC)
        self.assertIsNotNone(fw.alert_text(status_with(("2026-11-29 10:14:00", "network_error", False)), now))

    def test_events_before_the_window_are_not_repeated(self):
        now = dt.datetime(2026, 11, 29, 11, 12, 30, tzinfo=UTC)
        self.assertIsNone(fw.alert_text(status_with(("2026-11-29 10:00:00", "network_error", False)), now))


class AlertText(unittest.TestCase):
    def test_no_alert_when_quiet(self):
        self.assertIsNone(fw.alert_text(status_with(last_24h=5), NOW))

    def test_alert_names_the_provider_and_reason(self):
        text = fw.alert_text(status_with(("2026-11-29 14:00:00", "provider_auth", False), ("2026-11-29 14:01:00", "provider_auth", False)), NOW) or ""
        self.assertIn("groq", text)
        self.assertIn("2 ครั้ง", text)
        self.assertIn("401/403", text)

    def test_no_provider_name_when_not_a_second_provider(self):
        status = status_with(("2026-11-29 14:00:00", "rate_limited", False))
        status["fallback_provider"] = {"configured": False, "name": None}
        text = fw.alert_text(status, NOW) or ""
        self.assertIn("โมเดลสำรอง", text)
        self.assertNotIn("groq", text.lower())

    def test_failed_fallback_says_no_answer(self):
        text = fw.alert_text(status_with(("2026-11-29 14:00:00", "network_error", True)), NOW) or ""
        self.assertIn("🚨", text)
        self.assertIn("ไม่ได้คำตอบ", text)

    def test_a_full_recent_list_is_reported_as_a_lower_bound(self):
        events = [("2026-11-29 14:%02d:00" % (i % 12), "network_error", False) for i in range(50)]
        self.assertIn("50+ ครั้ง", fw.alert_text(status_with(*events, last_24h=60), NOW) or "")

    def test_a_failed_run_behind_a_burst_still_escalates(self):
        events = [("2026-11-29 13:20:00", "network_error", True)] + [("2026-11-29 14:%02d:00" % (i % 12), "network_error", False) for i in range(50)]
        text = fw.alert_text(status_with(*events, last_24h=80), NOW) or ""
        self.assertIn("🚨", text)
        self.assertIn("51+ ครั้ง", text)
        self.assertIn("ตัวสำรองล้ม 1+", text)

    def test_a_cut_list_with_a_failed_run_inside_the_newest_50_is_a_lower_bound(self):
        events = [("2026-11-29 14:%02d:00" % (i % 12), "network_error", False) for i in range(49)]
        events.append(("2026-11-29 14:11:30", "network_error", True))
        self.assertIn("50+ ครั้ง", fw.alert_text(status_with(*events, last_24h=51), NOW) or "")

    def test_an_exact_list_is_not_marked(self):
        events = [("2026-11-29 14:%02d:00" % (i % 12), "network_error", False) for i in range(50)]
        self.assertIn("50 ครั้ง", fw.alert_text(status_with(*events, last_24h=50), NOW) or "")

    def test_unknown_reason_is_shown_raw(self):
        self.assertIn("weird_class", fw.alert_text(status_with(("2026-11-29 14:00:00", "weird_class", False)), NOW) or "")


class Activity(unittest.TestCase):
    def test_quiet_window_sends_nothing(self):
        rc, sent, _ = run(fw.activity, {"/api/ai/status": status_with()}, now=NOW)
        self.assertEqual(rc, 0)
        self.assertEqual([s[0] for s in sent], ["/api/ai/status"])
        self.assertEqual(sent[0][1], "Bearer t0k")
        self.assertNotIn("urllib", sent[0][2].lower())  # monitor WAF 403s the default urllib UA

    def test_failover_sends_one_alert_without_printing_secrets(self):
        rc, sent, output = run(fw.activity, {"/api/ai/status": status_with(("2026-11-29 14:00:00", "network_error", False))}, now=NOW)
        self.assertEqual(rc, 0)
        self.assertEqual([s[0] for s in sent], ["/api/ai/status", "telegram"])
        self.assertIn("chat_id=42", sent[1][1])
        self.assertNotIn("t0k", output)
        self.assertNotIn("bot", output.replace("alert sent", ""))

    def test_old_gateway_without_recent_fails_loudly(self):
        rc, _, output = run(fw.activity, {"/api/ai/status": {"fallback_activity": {"last_1h": 0}}})
        self.assertEqual(rc, 1)
        self.assertIn("no fallback_activity.recent", output)

    def test_missing_token_fails(self):
        with mock.patch.dict(os.environ, {"GATEWAY_STATUS_TOKEN": ""}):
            with self.assertRaises(RuntimeError):
                fw.activity()

    def test_redirects_are_not_followed(self):
        self.assertIsNone(fw._NoRedirect().redirect_request(None, None, 302, "Found", {}, "https://evil.example/"))


class Probe(unittest.TestCase):
    def test_probe_ok_sends_nothing(self):
        reply = {"ok": True, "provider": "groq", "model": "m", "fallback_used": True, "answered": True}
        rc, sent, output = run(fw.probe, {"/api/ai/fallback-probe": reply}, keep_timeouts=True)
        self.assertEqual(rc, 0)
        self.assertIn(("timeout", 150), sent)
        sent = [s for s in sent if s[0] != "timeout"]
        self.assertEqual([s[0] for s in sent], ["/api/ai/fallback-probe"])
        self.assertEqual(sent[0][3], "POST")
        self.assertIn("fallback probe ok", output)

    def test_probe_http_error_alerts(self):
        error = urllib.error.HTTPError("u", 502, "Bad", {}, io.BytesIO(b'{"code": "provider_auth"}'))  # type: ignore[arg-type]
        rc, sent, _ = run(fw.probe, {"/api/ai/fallback-probe": error})
        self.assertEqual(rc, 1)
        self.assertEqual(sent[-1][0], "telegram")
        self.assertIn("provider_auth", sent[-1][1])

    def test_probe_not_answered_alerts(self):
        rc, sent, _ = run(fw.probe, {"/api/ai/fallback-probe": {"ok": False, "provider": "groq", "answered": False}})
        self.assertEqual(rc, 1)
        self.assertEqual(sent[-1][0], "telegram")

    def _refused(self, status, http=503, code="provider_fallback_not_configured"):
        body = io.BytesIO(json.dumps({"code": code}).encode())
        error = urllib.error.HTTPError("u", http, "Refused", {}, body)  # type: ignore[arg-type]
        return run(fw.probe, {"/api/ai/fallback-probe": error, "/api/ai/status": status})

    def test_probe_switched_off_sends_nothing(self):
        rc, sent, output = self._refused(OFF)
        self.assertEqual(rc, 0)
        self.assertNotIn("telegram", [s[0] for s in sent])
        self.assertIn("switched off", output)

    def test_probe_half_configured_or_unknown_still_alerts(self):
        half = {**OFF, "fallback_provider": {"configured": False, "base_url_configured": True}}
        for status in (half, {**OFF, "configured": False}, {}, None, urllib.error.URLError("down"),
                       http.client.IncompleteRead(b"")):
            with self.subTest(status=status):
                rc, sent, _ = self._refused(status)
                self.assertEqual(rc, 1)
                self.assertEqual(sent[-1][0], "telegram")
                self.assertIn("provider_fallback_not_configured", sent[-1][1])

    def test_probe_other_refusals_alert_also_when_switched_off(self):
        for status, code in ((503, "not_configured"), (403, "insufficient_scope"), (503, None)):
            with self.subTest(status=status, code=code):
                rc, sent, _ = self._refused(OFF, status, code)
                self.assertEqual(rc, 1)
                self.assertEqual(sent[-1][0], "telegram")


if __name__ == "__main__":
    unittest.main()
