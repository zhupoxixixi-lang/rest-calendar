"""生成 r/<日期>.ics：每个休息日一个日历事件，前一晚 18:00 和 22:00（北京时间）各提醒一次。

用法：python tools/make_reminders.py 2026-12-24 2029-12-31
结束日期改动后，同步修改 index.html 里的 REMINDER_LAST。

每个文件只放一个事件：iOS 27 打开含多个事件的 .ics 时不提供添加按钮。
"""
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

WEEKDAYS = "一二三四五六日"
OUT = Path(__file__).resolve().parent.parent / "r"


def reminder(day: date) -> str:
    # 北京时间前一天 22:00，即 UTC 前一天 14:00。
    start = datetime(day.year, day.month, day.day, 14) - timedelta(days=1)
    end = start + timedelta(minutes=15)
    title = f"明天休息（{day.month}月{day.day}日 周{WEEKDAYS[day.weekday()]}）"
    alarms = []
    for trigger in ("-PT4H", "PT0S"):
        alarms += ["BEGIN:VALARM", "ACTION:DISPLAY", f"DESCRIPTION:{title}", f"TRIGGER:{trigger}", "END:VALARM"]
    lines = [
        "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//rest-calendar//reminder//ZH", "CALSCALE:GREGORIAN",
        "BEGIN:VEVENT", f"UID:rest-{day.isoformat()}@rest-calendar", "DTSTAMP:20261224T000000Z",
        f"DTSTART:{start:%Y%m%dT%H%M%SZ}", f"DTEND:{end:%Y%m%dT%H%M%SZ}",
        f"SUMMARY:{title}", "DESCRIPTION:来自休班日历", "TRANSP:TRANSPARENT",
        *alarms, "END:VEVENT", "END:VCALENDAR",
    ]
    return "\r\n".join(lines) + "\r\n"


def main() -> None:
    first, last = (date.fromisoformat(arg) for arg in sys.argv[1:3])
    OUT.mkdir(exist_ok=True)
    day = first
    while day <= last:
        (OUT / f"{day.isoformat()}.ics").write_bytes(reminder(day).encode("utf-8"))
        day += timedelta(days=1)


main()
