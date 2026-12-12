from __future__ import annotations

import re
from datetime import datetime, timezone

_SECRET = re.compile(
    r"bot\d+:[A-Za-z0-9_-]+"
    r"|https://api\.telegram\.org/\S+"
    r"|\b\d{6,}:[A-Za-z0-9_-]{20,}\b"
)
_logged: set[str] = set()


def utcnow() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def safe(value: object) -> str:
    text = _SECRET.sub("<redacted>", str(value)).replace("\n", " ").strip()
    if len(text) > 300:
        text = text[:300] + "..."
    return text


def log(event: str, **fields: object) -> None:
    parts = [utcnow(), event]
    for key, value in fields.items():
        text = safe(value)
        if text == "" or any(ch.isspace() for ch in text):
            text = '"' + text.replace('"', "'") + '"'
        parts.append(f"{key}={text}")
    print(" ".join(parts), flush=True)


def log_once(key: str, event: str, **fields: object) -> None:
    if key in _logged:
        return
    _logged.add(key)
    log(event, **fields)
