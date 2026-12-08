#!/usr/bin/env python3
"""
Світло-бот для Прикарпаттяобленерго: сповіщення в Telegram про планові відключення.

Що робить при кожному запуску:
  1. Бере графік з відкритого репозиторію yaroslav2901/OE_OUTAGE_DATA
     (його автор кожні ~10 хв забирає дані з svitlo.oe.if.ua).
  2. Якщо графік твоєї підчерги на якийсь день з'явився або змінився — надсилає його.
  3. За REMIND_MINUTES хвилин до відключення — нагадує.
  4. Перед поверненням світла — теж нагадує (можна вимкнути).
  5. Якщо дані довго не оновлюються або недоступні — один раз попереджає.

Стан (що вже надіслано) зберігається у state.json поруч зі скриптом.
Залежностей немає — тільки стандартна бібліотека Python 3.9+.

Змінні середовища:
  TELEGRAM_TOKEN     — токен бота від @BotFather (обов'язково)
  TELEGRAM_CHAT_ID   — твій chat id (обов'язково)
  GROUP              — підчерга, напр. "2.1" (обов'язково)
  REMIND_MINUTES     — за скільки хвилин попереджати (30)
  REMIND_RETURN      — "1" — нагадувати про повернення світла, "0" — ні (1)
  DATA_URL           — звідки брати дані (за замовчуванням — OE_OUTAGE_DATA)
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import sys
import urllib.parse
import urllib.request
from pathlib import Path
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Europe/Kyiv")
DEFAULT_URL = (
    "https://raw.githubusercontent.com/yaroslav2901/OE_OUTAGE_DATA/"
    "main/data/Prykarpattiaoblenerho.json"
)
STATE_FILE = Path(__file__).with_name("state.json")
STALE_HOURS = 3      # якщо дані не оновлювались довше — попередити
FAIL_LIMIT = 6       # стільки невдалих запусків поспіль (~1 год) — попередити
WEEKDAYS = ["пн", "вт", "ср", "чт", "пт", "сб", "нд"]

# Значення в JSON → які півгодини без світла (перша, друга)
OFF = {"no": (True, True), "first": (True, False), "second": (False, True)}


# ---------------------------------------------------------------- helpers

def env(name: str, default: str | None = None) -> str:
    value = os.environ.get(name, default)
    if value is None or value == "":
        sys.exit(f"Не задано змінну {name}")
    return value


def http_json(url: str, data: dict | None = None) -> dict:
    body = urllib.parse.urlencode(data).encode() if data is not None else None
    req = urllib.request.Request(url, data=body, headers={"User-Agent": "svitlo-bot"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode())


def send(text: str) -> None:
    token, chat = env("TELEGRAM_TOKEN"), env("TELEGRAM_CHAT_ID")
    http_json(
        f"https://api.telegram.org/bot{token}/sendMessage",
        {"chat_id": chat, "text": text, "parse_mode": "HTML",
         "disable_web_page_preview": "true"},
    )


def load_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return {"days": {}, "sent": [], "fails": 0, "stale_warned": False, "first_run": True}


def save_state(state: dict) -> None:
    STATE_FILE.write_text(json.dumps(state, ensure_ascii=False, indent=1, sort_keys=True) + "\n")


def hhmm(t: dt.datetime) -> str:
    return t.strftime("%H:%M")


def end_hhmm(date_iso: str, minutes: int) -> str:
    return "24:00" if minutes == 1440 else hhmm(to_dt(date_iso, minutes))


def day_label(d: dt.date, today: dt.date) -> str:
    prefix = {0: "Сьогодні", 1: "Завтра"}.get((d - today).days, "")
    base = f"{WEEKDAYS[d.weekday()]}, {d.strftime('%d.%m')}"
    return f"{prefix} ({base})" if prefix else base.capitalize()


def to_dt(date_iso: str, minutes: int) -> dt.datetime:
    d = dt.date.fromisoformat(date_iso)
    extra, mins = divmod(minutes, 1440)
    return dt.datetime.combine(d + dt.timedelta(days=extra),
                               dt.time(mins // 60, mins % 60), tzinfo=TZ)


def merge(intervals: list[tuple[int, int]]) -> list[tuple[int, int]]:
    out: list[list[int]] = []
    for s, e in sorted(intervals):
        if out and s <= out[-1][1]:
            out[-1][1] = max(out[-1][1], e)
        else:
            out.append([s, e])
    return [(s, e) for s, e in out]


# ---------------------------------------------------------------- parsing

def parse_days(data: dict, group: str) -> dict[str, dict]:
    """{"2026-12-08": {"off": [(хв_від, хв_до), ...], "maybe": [...]}}"""
    key = f"GPV{group}"
    days = {}
    for ts, groups in data.get("fact", {}).get("data", {}).items():
        if key not in groups:
            continue
        date_iso = dt.datetime.fromtimestamp(int(ts), TZ).date().isoformat()
        off, maybe = [], []
        for hour, value in groups[key].items():
            start = (int(hour) - 1) * 60          # "1" = 00:00–01:00
            if value in OFF:
                first, second = OFF[value]
                if first:
                    off.append((start, start + 30))
                if second:
                    off.append((start + 30, start + 60))
            elif value == "maybe":
                maybe.append((start, start + 60))
        days[date_iso] = {"off": merge(off), "maybe": merge(maybe)}
    return days


def available_groups(data: dict) -> list[str]:
    groups = set()
    for g in data.get("fact", {}).get("data", {}).values():
        groups.update(k.removeprefix("GPV") for k in g)
    return sorted(groups)


def outages(days: dict) -> list[tuple[dt.datetime, dt.datetime]]:
    """Усі відключення як (початок, кінець), з об'єднанням через північ."""
    result: list[list[dt.datetime]] = []
    for date_iso in sorted(days):
        for s, e in days[date_iso]["off"]:
            start, end = to_dt(date_iso, s), to_dt(date_iso, e)
            if result and start <= result[-1][1]:
                result[-1][1] = max(result[-1][1], end)
            else:
                result.append([start, end])
    return [(a, b) for a, b in result]


def fingerprint(day: dict) -> str:
    return hashlib.sha1(json.dumps([day["off"], day["maybe"]]).encode()).hexdigest()[:12]


def format_day(date_iso: str, day: dict, today: dt.date, group: str, changed: bool) -> str:
    d = dt.date.fromisoformat(date_iso)
    title = "🔄 Графік змінено" if changed else "📅 Графік"
    lines = [f"<b>{title}: {day_label(d, today)}</b>", f"Підчерга {group}"]
    if day["off"]:
        total = 0
        for s, e in day["off"]:
            lines.append(f"🌑 {hhmm(to_dt(date_iso, s))} – {end_hhmm(date_iso, e)}")
            total += e - s
        h, m = divmod(total, 60)
        lines.append(f"Разом без світла: {h} год{f' {m} хв' if m else ''}")
    else:
        lines.append("✅ Відключень немає")
    for s, e in day["maybe"]:
        lines.append(f"🌗 можливе: {hhmm(to_dt(date_iso, s))} – {end_hhmm(date_iso, e)}")
    return "\n".join(lines)


# ---------------------------------------------------------------- main logic

def run(data: dict, now: dt.datetime, state: dict, group: str,
        remind_min: int, remind_return: bool) -> tuple[list[str], dict]:
    """На вході дані й стан, на виході — повідомлення для надсилання і новий стан."""
    messages: list[str] = []
    days = parse_days(data, group)
    if not days and data.get("fact", {}).get("data"):
        sys.exit(f"Підчергу {group} не знайдено. Є: {', '.join(available_groups(data))}")
    today = now.date()
    first_run = state.get("first_run", False)

    # 1) новий або змінений графік (минулі дні ігноруємо)
    for date_iso in sorted(days):
        if date_iso < today.isoformat():
            continue
        fp = fingerprint(days[date_iso])
        old = state["days"].get(date_iso)
        if old != fp:
            messages.append(format_day(date_iso, days[date_iso], today, group, old is not None))
            state["days"][date_iso] = fp

    # 2) нагадування
    sent = set(state["sent"])
    for start, end in outages(days):
        to_start = (start - now).total_seconds() / 60
        key = f"off-{start.isoformat()}"
        if -5 < to_start <= remind_min and key not in sent:
            sent.add(key)
            if not first_run:
                when = f"через {round(to_start)} хв" if to_start >= 1 else "зараз"
                messages.append(f"⚡️ <b>Світло вимкнуть {when}</b> — о {hhmm(start)}\n"
                                f"Має повернутися о {hhmm(end)}")
        to_end = (end - now).total_seconds() / 60
        key = f"on-{end.isoformat()}"
        if remind_return and -5 < to_end <= 15 and key not in sent:
            sent.add(key)
            if not first_run:
                messages.append(f"💡 Світло має повернутися о {hhmm(end)}")

    # 3) дані «застигли»?
    updated = data.get("lastUpdated")
    if updated:
        age = now - dt.datetime.fromisoformat(updated.replace("Z", "+00:00"))
        if age > dt.timedelta(hours=STALE_HOURS) and not state.get("stale_warned"):
            messages.append(f"⚠️ Дані не оновлювалися вже {int(age.total_seconds() // 3600)} год. "
                            "Перевір графік на svitlo.oe.if.ua вручну.")
            state["stale_warned"] = True
        elif age <= dt.timedelta(hours=STALE_HOURS):
            state["stale_warned"] = False

    # прибираємо старе, щоб state.json не ріс
    cutoff = (today - dt.timedelta(days=2)).isoformat()
    state["days"] = {k: v for k, v in state["days"].items() if k >= cutoff}
    state["sent"] = sorted(k for k in sent if k.split("-", 1)[1][:10] >= cutoff)
    state["first_run"] = False
    return messages, state


def main() -> None:
    group = env("GROUP").removeprefix("GPV")
    remind_min = int(env("REMIND_MINUTES", "30"))
    remind_return = env("REMIND_RETURN", "1") == "1"
    state = load_state()

    try:
        data = http_json(env("DATA_URL", DEFAULT_URL))
    except Exception as err:
        state["fails"] = state.get("fails", 0) + 1
        print(f"Не вдалося отримати графік ({state['fails']} раз поспіль): {err}")
        if state["fails"] == FAIL_LIMIT:
            send("⚠️ Бот уже близько години не може отримати графік. Перевір вручну на svitlo.oe.if.ua.")
        save_state(state)
        return

    if state.get("fails", 0) >= FAIL_LIMIT:
        send("✅ Зв'язок з даними відновлено.")
    state["fails"] = 0

    messages, state = run(data, dt.datetime.now(TZ), state, group, remind_min, remind_return)
    for text in messages:
        send(text)
        print("Надіслано:", text.replace("\n", " | "))
    if not messages:
        print("Нічого нового.")
    save_state(state)


if __name__ == "__main__":
    main()
