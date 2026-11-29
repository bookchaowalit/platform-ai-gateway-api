#!/usr/bin/env python3
"""Fallback watch for the hosted AI gateway (stdlib only).

  activity  read GET /api/ai/status; send a Telegram alert when the gateway answered on its
            fallback model in the last hour (the primary provider is failing over).
  notify    send one Telegram message given on the command line (used when the weekly Groq
            path probe fails).

Environment: GATEWAY_URL (default https://api.bookchaowalit.com), GATEWAY_STATUS_TOKEN
(api:read scoped token), TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID. Never prints a secret.
Exit 0 = ok or alert sent, 1 = the check itself failed (status unreachable, Telegram refused).
"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

UA = "ai-gateway-fallback-watch/1"

REASONS = {
    "provider_auth": "OpenAI ปฏิเสธ key (401/403) — key อาจถูกยกเลิกหรือหมดอายุ",
    "network_error": "ติดต่อ OpenAI ไม่ได้",
    "timeout": "OpenAI ตอบช้าเกินกำหนด",
    "rate_limited": "OpenAI จำกัด rate (429) หรือ quota หมด",
    "provider_rejected": "OpenAI ตอบ error (เช่น 5xx)",
}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never follow a redirect: it would carry the bearer token to another host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ARG002
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def _request(url: str, *, token: str | None = None, data: bytes | None = None) -> dict:
    headers = {"User-Agent": UA, "Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if data is not None:
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    with _OPENER.open(urllib.request.Request(url, data=data, headers=headers), timeout=30) as resp:
        return json.load(resp)


def send_telegram(text: str) -> None:
    bot, chat = os.environ.get("TELEGRAM_BOT_TOKEN", ""), os.environ.get("TELEGRAM_CHAT_ID", "")
    if not bot or not chat:
        raise RuntimeError("TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set")
    body = urllib.parse.urlencode({"chat_id": chat, "text": text, "disable_web_page_preview": "true"}).encode()
    try:
        result = _request(f"https://api.telegram.org/bot{bot}/sendMessage", data=body)
    except urllib.error.HTTPError as error:  # the URL holds the bot token: never print it
        raise RuntimeError(f"telegram refused: http {error.code}") from None
    if not result.get("ok"):
        raise RuntimeError("telegram refused the message")


def alert_text(activity: dict) -> str | None:
    """The alert for one status read, or None when nothing failed over in the last hour."""
    count = int(activity.get("last_1h") or 0)
    if count <= 0:
        return None
    reason = activity.get("last_primary_error_class") or "unknown"
    failed = int(activity.get("last_1h_failed") or 0)
    head = "🚨 AI gateway: OpenAI ล่ม และตัวสำรอง Groq ก็ตอบไม่ได้บางครั้ง" if failed else "⚠️ AI gateway ใช้ตัวสำรอง (Groq)"
    lines = [
        head,
        f"ชั่วโมงที่ผ่านมา: {count} ครั้ง (ตัวสำรองล้ม {failed}) · 24 ชม.: {int(activity.get('last_24h') or 0)} ครั้ง",
        f"สาเหตุล่าสุด: {REASONS.get(reason, reason)}",
        f"ล่าสุด (UTC): {activity.get('last_at') or '-'}",
        ("คำขอที่ตัวสำรองล้มไม่ได้คำตอบ — " if failed else "แอปยังตอบได้ แต่คำขอ private และโมเดลเฉพาะ subject ไม่ fallback — ") + "เช็ก OpenAI",
    ]
    return "\n".join(lines)


def activity() -> int:
    url = os.environ.get("GATEWAY_URL", "https://api.bookchaowalit.com").rstrip("/") + "/api/ai/status"
    token = os.environ.get("GATEWAY_STATUS_TOKEN", "")
    if not token:
        print("GATEWAY_STATUS_TOKEN not set", file=sys.stderr)
        return 1
    try:
        status = _request(url, token=token)
    except (urllib.error.URLError, TimeoutError, ValueError) as error:
        code = getattr(error, "code", None)
        print(f"status read failed: {'http ' + str(code) if code else type(error).__name__}", file=sys.stderr)
        return 1
    data = status.get("fallback_activity")
    if not isinstance(data, dict):
        print("status has no fallback_activity (gateway older than this watcher?)", file=sys.stderr)
        return 1
    print(json.dumps({"fallback_activity": data, "fallback_provider": status.get("fallback_provider")}))
    text = alert_text(data)
    if text:
        send_telegram(text)
        print("alert sent")
    return 0


def main(argv: list[str]) -> int:
    if len(argv) >= 2 and argv[1] == "activity":
        return activity()
    if len(argv) >= 3 and argv[1] == "notify":
        send_telegram(argv[2])
        print("message sent")
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except RuntimeError as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
