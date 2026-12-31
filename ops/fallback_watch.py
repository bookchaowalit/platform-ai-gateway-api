#!/usr/bin/env python3
"""Fallback watch for the hosted AI gateway (stdlib only).

  activity  read GET /api/ai/status; send a Telegram alert for every fallback run since the
            previous scheduled slot (the primary provider is failing over).
  probe     call POST /api/ai/fallback-probe: the gateway sends one short request straight to its
            configured fallback, with its own key, budget and telemetry; alert when it fails. A
            fallback that is switched off (no base URL and no fallback model) is not a failure.
  notify    send one Telegram message given on the command line.

Environment: GATEWAY_URL (default https://api.bookchaowalit.com), GATEWAY_STATUS_TOKEN (scoped
token, `api:read` + `ai:probe`), TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, and SLOT_MINUTE (the
minute of the hourly schedule, default 12). Never prints a secret.
Exit 0 = ok or alert sent, 1 = the check failed (status unreachable, probe failed, Telegram refused).
"""
from __future__ import annotations

import datetime as dt
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

UA = "ai-gateway-fallback-watch/1"

REASONS = {
    "provider_auth": "ผู้ให้บริการหลักปฏิเสธ key (401/403) — key อาจถูกยกเลิกหรือหมดอายุ",
    "network_error": "ติดต่อผู้ให้บริการหลักไม่ได้",
    "timeout": "ผู้ให้บริการหลักตอบช้าเกินกำหนด",
    "rate_limited": "ผู้ให้บริการหลักจำกัด rate (429) หรือ quota หมด",
    "provider_rejected": "ผู้ให้บริการหลักตอบ error (เช่น 5xx)",
}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never follow a redirect: it would carry the bearer token to another host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ARG002
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def _request(url: str, *, token: str | None = None, data: bytes | None = None, form: bool = True, timeout: int = 60) -> dict:
    headers = {"User-Agent": UA, "Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if data is not None and form:
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    request = urllib.request.Request(url, data=data, headers=headers, method="POST" if data is not None else "GET")
    with _OPENER.open(request, timeout=timeout) as resp:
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
    except urllib.error.URLError:
        raise RuntimeError("telegram unreachable") from None
    if not result.get("ok"):
        raise RuntimeError("telegram refused the message")


def window_start(now: dt.datetime, slot_minute: int = 12) -> dt.datetime:
    """Start of the window this run owns: the scheduled slot before the current one.

    A run at 11:15 for the 11:12 slot reads from 10:12, the slot the previous run belonged to, so a
    late previous run (10:40) cannot leave a gap. Only events between a slot and the late run that
    owned it can be reported twice.
    """
    slot = now.replace(minute=slot_minute, second=0, microsecond=0)
    if slot > now:
        slot -= dt.timedelta(hours=1)
    return slot - dt.timedelta(hours=1)


def _parse(at: object) -> dt.datetime | None:
    try:
        return dt.datetime.strptime(str(at), "%Y-%m-%d %H:%M:%S").replace(tzinfo=dt.timezone.utc)
    except ValueError:
        return None


def alert_text(status: dict, now: dt.datetime, slot_minute: int = 12) -> str | None:
    """The alert for one status read, or None when no fallback run fell in this run's window."""
    activity = status.get("fallback_activity") or {}
    start = window_start(now, slot_minute)
    events = []
    for event in activity.get("recent") or []:
        at = _parse(event.get("at"))
        if at is not None and at >= start:
            events.append(event)
    if not events:
        return None
    failed = sum(1 for e in events if e.get("failed"))
    # status lists the newest 50 runs plus up to 50 older failed ones. When the 24 h total is larger than
    # the list and the newest-50 cut falls inside this window, the count is only a lower bound.
    recent = activity.get("recent") or []
    newest = sorted((t for e in recent if (t := _parse(e.get("at"))) is not None), reverse=True)[:50]
    truncated = int(activity.get("last_24h") or 0) > len(recent)
    count = f"{len(events)}+" if truncated and len(newest) == 50 and newest[-1] >= start else str(len(events))
    reason = events[-1].get("primary_error_class") or "unknown"
    fallback = status.get("fallback_provider") or {}
    target = f"ตัวสำรอง ({fallback.get('name')})" if fallback.get("configured") and fallback.get("name") else "โมเดลสำรอง"
    head = f"🚨 AI gateway: ผู้ให้บริการหลักล้ม และ{target}ก็ตอบไม่ได้บางครั้ง" if failed else f"⚠️ AI gateway ใช้{target}"
    lines = [
        head,
        f"ตั้งแต่ {start:%H:%M} UTC: {count} ครั้ง (ตัวสำรองล้ม {failed}{'+' if count.endswith('+') else ''})"
        f" · 24 ชม.: {int(activity.get('last_24h') or 0)} ครั้ง",
        f"สาเหตุล่าสุด: {REASONS.get(reason, reason)}",
        f"ล่าสุด (UTC): {events[-1].get('at')}",
        ("คำขอที่ตัวสำรองล้มไม่ได้คำตอบ" if failed else "คำขอที่ fallback ได้ยังได้คำตอบ")
        + " · คำขอที่ไม่ fallback (เช่น โมเดลเฉพาะ subject หรือ private ที่ยังไม่อนุญาต) ล้ม — เช็กผู้ให้บริการหลัก",
    ]
    return "\n".join(lines)


def _base() -> tuple[str, str]:
    url = os.environ.get("GATEWAY_URL", "https://api.bookchaowalit.com").rstrip("/")
    token = os.environ.get("GATEWAY_STATUS_TOKEN", "")
    if not token:
        raise RuntimeError("GATEWAY_STATUS_TOKEN not set")
    return url, token


def _describe(error: Exception) -> str:
    code = getattr(error, "code", None)
    return f"http {code}" if code else type(error).__name__


def activity(now: dt.datetime | None = None) -> int:
    url, token = _base()
    try:
        status = _request(url + "/api/ai/status", token=token)
    except (urllib.error.URLError, TimeoutError, ValueError) as error:
        print(f"status read failed: {_describe(error)}", file=sys.stderr)
        return 1
    data = status.get("fallback_activity")
    if not isinstance(data, dict) or not isinstance(data.get("recent"), list):
        print("status has no fallback_activity.recent (gateway older than this watcher?)", file=sys.stderr)
        return 1
    summary = {k: data.get(k) for k in ("last_1h", "last_1h_failed", "last_24h", "last_at", "last_primary_error_class")}
    print(json.dumps({"fallback_activity": summary, "fallback_provider": status.get("fallback_provider")}))
    text = alert_text(status, now or dt.datetime.now(dt.timezone.utc), int(os.environ.get("SLOT_MINUTE", "12")))
    if text:
        send_telegram(text)
        print("alert sent")
    return 0


def _switched_off(url: str, token: str) -> bool:
    """True only when the status is readable, the gateway is configured and no fallback provider is set."""
    try:
        status = _request(url + "/api/ai/status", token=token)
        return status["configured"] is True and status["fallback_provider"]["base_url_configured"] is False
    except Exception:  # noqa: BLE001 - whatever is wrong with the status, the probe's own failure is reported
        return False


def probe() -> int:
    url, token = _base()
    try:
        # Longer than the gateway's own provider deadline (at most 120 s) plus the response.
        result = _request(url + "/api/ai/fallback-probe", token=token, data=b"", form=False, timeout=150)
    except urllib.error.HTTPError as error:
        try:
            code = json.load(error).get("code")
        except Exception:  # noqa: BLE001 - the body is optional
            code = None
        result = {"ok": False, "http": error.code, "code": code if isinstance(code, str) and code.isidentifier() else None}
    except (urllib.error.URLError, TimeoutError, ValueError) as error:
        result = {"ok": False, "error": _describe(error)}
    keys = ("ok", "provider", "model", "fallback_used", "answered", "finish_reason", "total_tokens",
            "estimated_cost_usd", "latency_ms", "http", "code", "error")
    print(json.dumps({k: result.get(k) for k in keys if k in result}))
    if result.get("ok") is True:
        print("fallback probe ok")
        return 0
    # The gateway gives this code only when its whole configuration is valid and no fallback model is set.
    if (result.get("http"), result.get("code")) == (503, "provider_fallback_not_configured") and _switched_off(url, token):
        print("fallback is switched off: nothing to probe")
        return 0
    detail = ", ".join(f"{k}={result[k]}" for k in ("http", "code", "error", "provider", "answered") if k in result)
    send_telegram(
        "🚨 AI gateway: ทดสอบตัวสำรองรายสัปดาห์ไม่ผ่าน\n"
        f"{detail}\n"
        "ถ้าผู้ให้บริการหลักล่มตอนนี้ แอปจะไม่มีตัวสำรอง — เช็ก Railway AI_GATEWAY_FALLBACK_* (key, โมเดล)"
    )
    print("probe failed, alert sent", file=sys.stderr)
    return 1


def main(argv: list[str]) -> int:
    if len(argv) >= 2 and argv[1] == "activity":
        return activity()
    if len(argv) >= 2 and argv[1] == "probe":
        return probe()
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
