from __future__ import annotations

import json
import shutil
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from pipeline import config
from pipeline.collector import assign_roles
from pipeline.db import insert_raw
from pipeline.log import log


def _text(message: dict) -> str:
    value = message.get("text")
    if isinstance(value, list):
        parts = []
        for part in value:
            if isinstance(part, dict):
                parts.append(str(part.get("text") or ""))
            else:
                parts.append(str(part))
        return "".join(parts)
    if isinstance(value, str):
        return value
    return str(message.get("caption") or "")


def _entities(message: dict) -> list:
    if isinstance(message.get("text_entities"), list):
        return message["text_entities"]
    value = message.get("text")
    if isinstance(value, list):
        return [part for part in value if isinstance(part, dict)]
    return []


def _date(message: dict) -> str | None:
    unix = message.get("date_unixtime")
    if unix:
        return datetime.fromtimestamp(int(unix), timezone.utc).strftime(
            "%Y-%m-%dT%H:%M:%S.000Z"
        )
    raw = message.get("date")
    return str(raw) if raw else None


def _files(message: dict, root: Path) -> list[tuple[str, Path]]:
    specs: list[tuple[str, str]] = []
    photo = message.get("photo")
    if isinstance(photo, str):
        specs.append(("photo", photo))
    document = message.get("file")
    if isinstance(document, str):
        mime = str(message.get("mime_type") or "")
        media_type = str(message.get("media_type") or "")
        kind = "video" if mime.startswith("video") or media_type.startswith("video") else "document"
        specs.append((kind, document))
    found = []
    base = root.resolve()
    for kind, relative in specs:
        candidate = (root / relative).resolve()
        if not candidate.is_relative_to(base):
            log("import_skip_file", reason="outside_export", file=relative)
            continue
        if not candidate.is_file():
            log("import_skip_file", reason="missing", file=relative)
            continue
        found.append((kind, candidate))
    return found


def _groups(messages: list[dict]) -> list[list[dict]]:
    buckets: dict[str, list[dict]] = {}
    order: list[tuple[str, object]] = []
    for message in messages:
        if message.get("type") != "message":
            continue
        group = message.get("grouped_id")
        if group:
            key = str(group)
            if key not in buckets:
                buckets[key] = []
                order.append(("group", key))
            buckets[key].append(message)
        else:
            order.append(("one", message))
    grouped: list[list[dict]] = []
    for kind, value in order:
        if kind == "group":
            grouped.append(buckets[str(value)])
        else:
            grouped.append([value])  # type: ignore[list-item]
    return grouped


def _store_group(
    conn: sqlite3.Connection,
    chat_id: str,
    messages: list[dict],
    root: Path,
) -> int | None:
    ordered = sorted(messages, key=lambda item: int(item.get("id") or 0))
    text = ""
    entities: list = []
    files: list[tuple[str, Path]] = []
    for message in ordered:
        piece = _text(message).strip()
        if len(piece) > len(text):
            text = piece
            entities = _entities(message)
        files.extend(_files(message, root))
    if not text and not files:
        return None
    ids = [int(message.get("id") or 0) for message in ordered]
    group = ordered[0].get("grouped_id")
    raw_id = insert_raw(
        conn,
        f"import:{chat_id}:{min(ids)}",
        "import",
        chat_id,
        ids,
        str(group) if group else None,
        text,
        entities,
        _date(ordered[0]),
        datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z"),
    )
    if raw_id is None:
        log("duplicate", dedupe=f"import:{chat_id}:{min(ids)}")
        return None
    dest = config.media_dir() / str(raw_id)
    dest.mkdir(parents=True, exist_ok=True)
    pending = [{"kind": kind, "src": src} for kind, src in files]
    assign_roles(pending)
    used: set[str] = set()
    for index, item in enumerate(pending, start=1):
        src = item["src"]
        name = src.name
        if name in used:
            name = f"{index}-{name}"
        used.add(name)
        target = dest / name
        shutil.copy2(src, target)
        size = target.stat().st_size
        conn.execute(
            """
            INSERT INTO media(raw_post_id, kind, role, file_name, local_path, bytes)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (raw_id, item["kind"], item["role"], name, str(target), size),
        )
        log(
            "media_saved",
            raw_id=raw_id,
            kind=item["kind"],
            role=item["role"],
            bytes=size,
            file=name,
        )
    log("imported", raw_id=raw_id, messages=",".join(str(item) for item in ids))
    return raw_id


def load_export(path_value: str, conn: sqlite3.Connection) -> int:
    path = Path(path_value)
    if path.is_dir():
        json_path = path / "result.json"
        root = path
    else:
        json_path = path
        root = path.parent
    if not json_path.is_file():
        raise FileNotFoundError(str(json_path))
    data = json.loads(json_path.read_text(encoding="utf-8"))
    messages = data.get("messages") if isinstance(data, dict) else None
    if not isinstance(messages, list):
        raise ValueError("export_missing_messages")
    chat_id = str(data.get("id") or "import")
    inserted = 0
    for group in _groups(messages):
        if _store_group(conn, chat_id, group, root):
            inserted += 1
    log("import_done", inserted=inserted, file=json_path.name)
    return inserted
