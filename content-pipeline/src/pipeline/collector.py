from __future__ import annotations

import json
import shutil
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote, urlsplit

from pipeline import config
from pipeline.db import (
    LOCAL_API_FLAG,
    OFFSET_CLOUD,
    get_kv,
    get_offset,
    insert_raw,
    offset_storage_key,
    set_offset,
)
from pipeline.http_util import HttpError, download, request_json
from pipeline.log import log, log_once, safe
from pipeline.pages import extract_urls

VIDEO_KINDS = {"video", "animation", "video_note"}
PHOTO_KINDS = {"photo"}
UPDATES = ["channel_post", "edited_channel_post"]


def _iso_from_unix(value: int | None) -> str | None:
    if not value:
        return None
    return datetime.fromtimestamp(value, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _caption(messages: list[dict]) -> tuple[str, list, int | None]:
    best = ""
    entities: list = []
    message_id = None
    for message in messages:
        text = message.get("caption") or message.get("text") or ""
        if not isinstance(text, str):
            text = ""
        if len(text) > len(best):
            best = text
            entities = message.get("caption_entities") or message.get("entities") or []
            message_id = int(message["message_id"])
    if not best:
        return "", [], None
    return best, entities, message_id


def _one_text(message: dict) -> tuple[str, list]:
    caption = message.get("caption")
    if isinstance(caption, str) and caption:
        entities = message.get("caption_entities") or message.get("entities") or []
        return caption, entities if isinstance(entities, list) else []
    text = message.get("text") or ""
    if not isinstance(text, str):
        text = ""
    entities = message.get("entities") or message.get("caption_entities") or []
    return text, entities if isinstance(entities, list) else []


def _reply_target(message: dict) -> int | None:
    reply = message.get("reply_to_message")
    if isinstance(reply, dict) and reply.get("message_id") is not None:
        return int(reply["message_id"])
    return None


def _window_minutes() -> int:
    try:
        value = int(config.pipeline().get("attach_window_minutes") or 10)
    except (TypeError, ValueError):
        value = 10
    return max(0, value)


def _has_body(text: str, entities: list) -> bool:
    return bool(text.strip()) or bool(extract_urls(text, entities))


def post_copy(conn: sqlite3.Connection, raw: sqlite3.Row) -> tuple[str, list]:
    parts: list[str] = []
    entities: list = []
    caption = raw["text"] or ""
    if caption.strip():
        parts.append(caption.strip())
    try:
        stored = json.loads(raw["entities"] or "[]")
    except json.JSONDecodeError:
        stored = []
    if isinstance(stored, list):
        entities.extend(stored)
    rows = conn.execute(
        """
        SELECT text, entities FROM attachments
        WHERE raw_post_id = ?
        ORDER BY id
        """,
        (raw["id"],),
    ).fetchall()
    for row in rows:
        piece = (row["text"] or "").strip()
        if piece:
            parts.append(piece)
        try:
            extra = json.loads(row["entities"] or "[]")
        except json.JSONDecodeError:
            extra = []
        if isinstance(extra, list):
            entities.extend(extra)
    return "\n\n".join(parts), entities


def apply_text_status(conn: sqlite3.Connection, raw_id: int, reason: str) -> str:
    raw = conn.execute("SELECT * FROM raw_posts WHERE id = ?", (raw_id,)).fetchone()
    if not raw:
        return ""
    text, entities = post_copy(conn, raw)
    ready = _has_body(text, entities)
    variants = conn.execute(
        "SELECT COUNT(*) AS c FROM variants WHERE raw_post_id = ?",
        (raw_id,),
    ).fetchone()
    if int(variants["c"]) or raw["status"] in {"generated", "drafted", "needs_regenerate"}:
        if raw["status"] != "needs_regenerate":
            conn.execute(
                """
                UPDATE raw_posts
                SET status = 'needs_regenerate', error = NULL, next_attempt_at = NULL
                WHERE id = ?
                """,
                (raw_id,),
            )
        log("needs_regenerate", raw_id=raw_id, reason=reason)
        return "needs_regenerate"
    if ready:
        conn.execute(
            """
            UPDATE raw_posts
            SET status = 'collected', error = NULL, attempts = 0, next_attempt_at = NULL
            WHERE id = ? AND status IN ('waiting_text', 'collected')
            """,
            (raw_id,),
        )
        log("text_ready", raw_id=raw_id, reason=reason)
        return "collected"
    conn.execute(
        """
        UPDATE raw_posts
        SET status = 'waiting_text', error = NULL, next_attempt_at = NULL
        WHERE id = ? AND status IN ('waiting_text', 'collected')
        """,
        (raw_id,),
    )
    log("waiting_text", raw_id=raw_id, reason=reason)
    return "waiting_text"


def post_by_message(conn: sqlite3.Connection, chat_id: str, message_id: int) -> sqlite3.Row | None:
    link = conn.execute(
        "SELECT raw_post_id FROM message_links WHERE chat_id = ? AND message_id = ?",
        (chat_id, message_id),
    ).fetchone()
    if not link:
        return None
    return conn.execute(
        "SELECT * FROM raw_posts WHERE id = ?",
        (link["raw_post_id"],),
    ).fetchone()


def ensure_message_links(conn: sqlite3.Connection) -> None:
    rows = conn.execute(
        """
        SELECT id, chat_id, message_ids FROM raw_posts
        WHERE EXISTS (SELECT 1 FROM media m WHERE m.raw_post_id = raw_posts.id)
        """
    ).fetchall()
    for row in rows:
        try:
            ids = json.loads(row["message_ids"] or "[]")
        except json.JSONDecodeError:
            continue
        if not isinstance(ids, list):
            continue
        for message_id in ids:
            conn.execute(
                """
                INSERT OR IGNORE INTO message_links(chat_id, message_id, raw_post_id)
                VALUES (?, ?, ?)
                """,
                (row["chat_id"], int(message_id), row["id"]),
            )


def bind_attachment(
    conn: sqlite3.Connection,
    raw_id: int,
    chat_id: str,
    message_id: int,
    text: str,
    entities: list,
    reason: str,
) -> bool:
    cursor = conn.execute(
        """
        INSERT OR IGNORE INTO attachments(
          raw_post_id, chat_id, message_id, text, entities, received_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        """,
        (
            raw_id,
            chat_id,
            message_id,
            text,
            json.dumps(entities, ensure_ascii=False),
            _now(),
        ),
    )
    if cursor.rowcount == 0:
        conn.execute(
            "DELETE FROM orphan_texts WHERE chat_id = ? AND message_id = ?",
            (chat_id, message_id),
        )
        log("attach", decision="duplicate", raw_id=raw_id, message_id=message_id)
        return False
    conn.execute(
        """
        INSERT INTO message_links(chat_id, message_id, raw_post_id)
        VALUES (?, ?, ?)
        ON CONFLICT(chat_id, message_id) DO UPDATE SET raw_post_id = excluded.raw_post_id
        """,
        (chat_id, message_id, raw_id),
    )
    conn.execute(
        "DELETE FROM orphan_texts WHERE chat_id = ? AND message_id = ?",
        (chat_id, message_id),
    )
    log("attach", decision=reason, raw_id=raw_id, message_id=message_id)
    apply_text_status(conn, raw_id, reason)
    return True


def _keep_orphan(conn: sqlite3.Connection, message: dict, text: str, entities: list) -> None:
    conn.execute(
        """
        INSERT INTO orphan_texts(
          chat_id, message_id, text, entities, message_date, received_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(chat_id, message_id) DO UPDATE SET
          text = excluded.text,
          entities = excluded.entities
        """,
        (
            str(message["chat"]["id"]),
            int(message["message_id"]),
            text,
            json.dumps(entities, ensure_ascii=False),
            _iso_from_unix(message.get("date")),
            _now(),
        ),
    )


def _album_pending(conn: sqlite3.Connection, chat_id: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM album_parts WHERE chat_id = ? LIMIT 1",
        (chat_id,),
    ).fetchone()
    return row is not None


def _latest_media(
    conn: sqlite3.Connection,
    chat_id: str,
    status: str | None = None,
    since: str | None = None,
) -> sqlite3.Row | None:
    sql = """
        SELECT * FROM raw_posts
        WHERE chat_id = ?
          AND EXISTS (SELECT 1 FROM media m WHERE m.raw_post_id = raw_posts.id)
    """
    args: list = [chat_id]
    if status:
        sql += " AND status = ?"
        args.append(status)
    if since:
        sql += " AND created_at >= ?"
        args.append(since)
    sql += " ORDER BY created_at DESC, id DESC LIMIT 1"
    return conn.execute(sql, args).fetchone()


def claim_orphans(conn: sqlite3.Connection, raw_id: int, chat_id: str) -> int:
    window = _window_minutes()
    now = datetime.now(timezone.utc)
    rows = conn.execute(
        "SELECT * FROM orphan_texts WHERE chat_id = ? ORDER BY message_id, id",
        (chat_id,),
    ).fetchall()
    claimed = 0
    for row in rows:
        try:
            received = datetime.strptime(row["received_at"], "%Y-%m-%dT%H:%M:%S.000Z").replace(
                tzinfo=timezone.utc
            )
        except (TypeError, ValueError):
            continue
        age = (now - received).total_seconds()
        if age < 0 or age > window * 60:
            continue
        try:
            entities = json.loads(row["entities"] or "[]")
        except json.JSONDecodeError:
            entities = []
        if not isinstance(entities, list):
            entities = []
        if bind_attachment(
            conn,
            raw_id,
            chat_id,
            int(row["message_id"]),
            row["text"] or "",
            entities,
            "orphan",
        ):
            claimed += 1
    return claimed


def receive_text(conn: sqlite3.Connection, message: dict) -> None:
    chat_id = str(message["chat"]["id"])
    message_id = int(message["message_id"])
    text, entities = _one_text(message)
    if not _has_body(text, entities):
        log("skip_empty", message_id=message_id)
        return
    reply = _reply_target(message)
    if reply is not None:
        post = post_by_message(conn, chat_id, reply)
        if post:
            bind_attachment(conn, post["id"], chat_id, message_id, text, entities, "reply")
            return
        log("attach", decision="reply_miss", message_id=message_id, reply_to=reply)
    if _album_pending(conn, chat_id):
        _keep_orphan(conn, message, text, entities)
        log("attach", decision="hold_for_album", message_id=message_id)
        return
    waiting = _latest_media(conn, chat_id, status="waiting_text")
    if waiting:
        bind_attachment(conn, waiting["id"], chat_id, message_id, text, entities, "waiting_text")
        return
    since = (
        datetime.now(timezone.utc) - timedelta(minutes=_window_minutes())
    ).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    recent = _latest_media(conn, chat_id, since=since)
    if recent:
        bind_attachment(conn, recent["id"], chat_id, message_id, text, entities, "window")
        return
    _keep_orphan(conn, message, text, entities)
    log("attach", decision="orphan", message_id=message_id)


def handle_edit(conn: sqlite3.Connection, message: dict) -> None:
    chat_id = str(message["chat"]["id"])
    message_id = int(message["message_id"])
    text, entities = _one_text(message)
    post = post_by_message(conn, chat_id, message_id)
    if post is None:
        orphan = conn.execute(
            "SELECT id FROM orphan_texts WHERE chat_id = ? AND message_id = ?",
            (chat_id, message_id),
        ).fetchone()
        if orphan:
            conn.execute(
                "UPDATE orphan_texts SET text = ?, entities = ? WHERE id = ?",
                (text, json.dumps(entities, ensure_ascii=False), orphan["id"]),
            )
            log("attach", decision="edit_orphan", message_id=message_id)
            return
        log("attach", decision="edit_unknown", message_id=message_id)
        return
    attachment = conn.execute(
        "SELECT id FROM attachments WHERE chat_id = ? AND message_id = ?",
        (chat_id, message_id),
    ).fetchone()
    if attachment:
        conn.execute(
            "UPDATE attachments SET text = ?, entities = ? WHERE id = ?",
            (text, json.dumps(entities, ensure_ascii=False), attachment["id"]),
        )
        log("attach", decision="edit_attachment", raw_id=post["id"], message_id=message_id)
        apply_text_status(conn, post["id"], "edit_attachment")
        return
    caption_id = post["caption_message_id"]
    if text.strip() or (caption_id is not None and int(caption_id) == message_id):
        conn.execute(
            """
            UPDATE raw_posts
            SET text = ?, entities = ?, caption_message_id = ?
            WHERE id = ?
            """,
            (
                text,
                json.dumps(entities, ensure_ascii=False),
                message_id,
                post["id"],
            ),
        )
        log("attach", decision="edit_caption", raw_id=post["id"], message_id=message_id)
        apply_text_status(conn, post["id"], "edit_caption")
        return
    log("attach", decision="edit_ignored", raw_id=post["id"], message_id=message_id)


def _files(message: dict) -> list[tuple[str, str, int | None]]:
    found: list[tuple[str, str, int | None]] = []
    photos = message.get("photo") or []
    if photos:
        best = max(photos, key=lambda item: item.get("file_size") or 0)
        found.append(("photo", best["file_id"], best.get("file_size")))
    for kind in ("video", "animation", "document", "video_note"):
        media = message.get(kind)
        if media and media.get("file_id"):
            found.append((kind, media["file_id"], media.get("file_size")))
    return found


def assign_roles(items: list[dict]) -> None:
    videos = [item for item in items if item.get("kind") in VIDEO_KINDS]
    photos = [item for item in items if item.get("kind") in PHOTO_KINDS]
    if len(videos) == 1 and photos:
        videos[0]["role"] = "main"
        photos[0]["role"] = "cover"
        for photo in photos[1:]:
            photo["role"] = "gallery"
        for item in items:
            item.setdefault("role", "gallery")
        return
    primary = videos or photos or items
    if primary:
        primary[0]["role"] = "main"
    for item in items:
        item.setdefault("role", "gallery")


def _api(token: str, method: str, base: str) -> str:
    return base.rstrip("/") + "/bot" + token + "/" + method


def _host(base: str) -> str:
    return urlsplit(base).netloc or base


def local_file(file_path: str) -> Path | None:
    if not file_path.startswith("/"):
        return None
    prefix = config.telegram_file_prefix().rstrip("/")
    root = config.telegram_file_root()
    if file_path != prefix and not file_path.startswith(prefix + "/"):
        return None
    relative = file_path[len(prefix) :].lstrip("/")
    root_resolved = root.resolve()
    candidate = (root / relative).resolve()
    if not candidate.is_relative_to(root_resolved):
        return None
    return candidate


def _place(src_name: str, dest_dir: Path) -> Path:
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / src_name
    index = 1
    while dest.exists():
        index += 1
        dest = dest_dir / f"{index}-{src_name}"
    return dest


def _download_one(
    token: str,
    file_id: str,
    dest_dir: Path,
    api_base: str,
) -> tuple[str | None, str | None, int | None, str | None]:
    try:
        _status, body = request_json(
            "POST",
            _api(token, "getFile", api_base),
            payload={"file_id": file_id},
            timeout=60,
        )
    except HttpError as exc:
        return None, None, None, safe(exc)
    if not isinstance(body, dict) or not body.get("ok"):
        description = ""
        if isinstance(body, dict):
            description = str(body.get("description") or "")
        return None, None, None, description or "get_file_failed"
    result = body.get("result") or {}
    remote = str(result.get("file_path") or "")
    reported = result.get("file_size")
    try:
        reported_size = int(reported) if reported is not None else None
    except (TypeError, ValueError):
        reported_size = None
    if not remote:
        return None, None, reported_size, "get_file_missing_path"
    name = Path(remote).name
    mapped = local_file(remote)
    if remote.startswith("/"):
        if mapped is None:
            return name, None, reported_size, "local_path_unmapped"
        if not mapped.is_file():
            return name, None, reported_size, "local_file_missing"
        dest = _place(name, dest_dir)
        try:
            shutil.copyfile(mapped, dest)
        except OSError:
            return name, None, reported_size, "local_file_unreadable"
        copied = dest.stat().st_size
        return dest.name, str(dest), copied, None
    dest = _place(name, dest_dir)
    try:
        copied = download(
            api_base.rstrip("/") + "/file/bot" + token + "/" + quote(remote, safe="/"),
            dest,
        )
    except (HttpError, OSError) as exc:
        dest.unlink(missing_ok=True)
        return name, None, reported_size, safe(exc)
    return dest.name, str(dest), copied, None


def store_messages(
    conn: sqlite3.Connection,
    messages: list[dict],
    source: str = "telegram",
    api_base: str | None = None,
) -> int | None:
    ordered = sorted(messages, key=lambda item: item.get("message_id") or 0)
    chat_id = str(ordered[0]["chat"]["id"])
    message_ids = [int(item["message_id"]) for item in ordered]
    text, entities, caption_message_id = _caption(ordered)
    group = ordered[0].get("media_group_id")
    dedupe = f"{source}:{chat_id}:{min(message_ids)}"
    raw_id = insert_raw(
        conn,
        dedupe,
        source,
        chat_id,
        message_ids,
        str(group) if group else None,
        text,
        entities,
        _iso_from_unix(ordered[0].get("date")),
        _now(),
        status="waiting_text",
    )
    if raw_id is None:
        log("duplicate", dedupe=dedupe)
        return None

    token = config.reader_token()
    base = (api_base or config.telegram_api_base()).rstrip("/")
    dest_dir = config.media_dir() / str(raw_id)
    pending: list[dict] = []
    for message in ordered:
        for kind, file_id, size in _files(message):
            pending.append({"kind": kind, "file_id": file_id, "reported": size})
    assign_roles(pending)
    for item in pending:
        if not token:
            conn.execute(
                "INSERT INTO media(raw_post_id, kind, role, error) VALUES (?, ?, ?, ?)",
                (raw_id, item["kind"], item["role"], "reader_token_missing"),
            )
            continue
        name, path, copied, error = _download_one(token, item["file_id"], dest_dir, base)
        conn.execute(
            """
            INSERT INTO media(raw_post_id, kind, role, file_name, local_path, bytes, error)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (raw_id, item["kind"], item["role"], name, path, copied, error),
        )
        if error:
            log(
                "media_skipped",
                raw_id=raw_id,
                kind=item["kind"],
                role=item["role"],
                reason=error,
                reported=item["reported"] or 0,
            )
        else:
            log(
                "media_saved",
                raw_id=raw_id,
                kind=item["kind"],
                role=item["role"],
                bytes=copied or 0,
                reported=item["reported"] or 0,
                file=name or "",
            )
    for message_id in message_ids:
        conn.execute(
            """
            INSERT OR IGNORE INTO message_links(chat_id, message_id, raw_post_id)
            VALUES (?, ?, ?)
            """,
            (chat_id, message_id, raw_id),
        )
    if caption_message_id is not None:
        conn.execute(
            "UPDATE raw_posts SET caption_message_id = ? WHERE id = ?",
            (caption_message_id, raw_id),
        )
    claimed = claim_orphans(conn, raw_id, chat_id)
    if not claimed:
        apply_text_status(conn, raw_id, "caption")
    status = conn.execute("SELECT status FROM raw_posts WHERE id = ?", (raw_id,)).fetchone()
    log(
        "stored",
        raw_id=raw_id,
        status=status["status"] if status else "",
        messages=",".join(str(item) for item in message_ids),
    )
    return raw_id


def save_album_part(conn: sqlite3.Connection, update_id: int, message: dict) -> None:
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    conn.execute(
        """
        INSERT OR IGNORE INTO album_parts(
          chat_id, media_group_id, message_id, update_id, payload, received_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        """,
        (
            str(message["chat"]["id"]),
            str(message["media_group_id"]),
            int(message["message_id"]),
            update_id,
            json.dumps(message, ensure_ascii=False),
            now,
        ),
    )


def pending_albums(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT COUNT(*) AS c FROM album_parts").fetchone()
    return int(row["c"])


def flush_albums(
    conn: sqlite3.Connection,
    force: bool = False,
    api_base: str | None = None,
) -> None:
    wait = int(config.pipeline().get("album_wait_seconds") or 5)
    rows = conn.execute(
        """
        SELECT chat_id, media_group_id, MAX(received_at) AS newest
        FROM album_parts
        GROUP BY chat_id, media_group_id
        """
    ).fetchall()
    cutoff = datetime.now(timezone.utc).timestamp() - (0 if force else wait)
    for row in rows:
        newest = datetime.strptime(row["newest"], "%Y-%m-%dT%H:%M:%S.000Z").replace(
            tzinfo=timezone.utc
        )
        if newest.timestamp() > cutoff:
            continue
        parts = conn.execute(
            """
            SELECT payload FROM album_parts
            WHERE chat_id = ? AND media_group_id = ?
            ORDER BY message_id
            """,
            (row["chat_id"], row["media_group_id"]),
        ).fetchall()
        messages = [json.loads(part["payload"]) for part in parts]
        if any(_files(message) for message in messages):
            store_messages(conn, messages, api_base=api_base)
        else:
            for message in messages:
                receive_text(conn, message)
        conn.execute(
            "DELETE FROM album_parts WHERE chat_id = ? AND media_group_id = ?",
            (row["chat_id"], row["media_group_id"]),
        )


def apply_updates(
    conn: sqlite3.Connection,
    updates: list[dict],
    api_base: str,
    offset_key: str,
) -> None:
    wanted = config.channel_id()
    for update in updates:
        update_id = int(update["update_id"])
        try:
            message = update.get("edited_channel_post") or update.get("channel_post")
            if not message:
                set_offset(conn, update_id + 1, offset_key)
                conn.commit()
                continue
            chat = str(message.get("chat", {}).get("id", ""))
            if chat != wanted:
                log("skip_chat", chat=chat)
                set_offset(conn, update_id + 1, offset_key)
                conn.commit()
                continue
            if update.get("edited_channel_post"):
                handle_edit(conn, message)
            elif message.get("media_group_id") and _files(message):
                save_album_part(conn, update_id, message)
            elif _files(message):
                store_messages(conn, [message], api_base=api_base)
            else:
                receive_text(conn, message)
            set_offset(conn, update_id + 1, offset_key)
            conn.commit()
        except Exception as exc:
            conn.rollback()
            log("update_failed", update_id=update_id, detail=safe(exc))
            raise


def poll(
    conn: sqlite3.Connection,
    timeout: int = 25,
    api_base: str | None = None,
    offset_key: str | None = None,
) -> bool:
    token = config.reader_token()
    if not token:
        config.warn_missing()
        return False
    if api_base is None:
        configured = config.telegram_api_base()
        if (
            configured != config.CLOUD_BOT_API
            and get_kv(conn, LOCAL_API_FLAG) != "done"
        ):
            log_once(
                "local-api",
                "waiting",
                reason="run migrate-local-api before polling the local Bot API",
            )
            base = config.CLOUD_BOT_API
        else:
            base = configured
    else:
        base = api_base
    base = base.rstrip("/")
    key = offset_key or offset_storage_key(conn)
    offset = get_offset(conn, key)
    payload: dict = {"timeout": timeout, "allowed_updates": UPDATES}
    if offset is not None:
        payload["offset"] = offset
    try:
        _status, body = request_json(
            "POST",
            _api(token, "getUpdates", base),
            payload=payload,
            timeout=timeout + 15,
        )
    except (HttpError, OSError) as exc:
        log("telegram_error", api=_host(base), detail=safe(exc))
        return False
    if not isinstance(body, dict) or not body.get("ok"):
        description = ""
        if isinstance(body, dict):
            description = str(body.get("description") or "")
        log("telegram_error", api=_host(base), detail=description or "getUpdates failed")
        return False
    updates = body.get("result") or []
    if updates:
        log("poll", updates=len(updates), api=_host(base))
    try:
        apply_updates(conn, updates, base, key)
    except Exception:
        return False
    return True


def drain_cloud(conn: sqlite3.Connection) -> int:
    token = config.reader_token()
    base = config.CLOUD_BOT_API
    total = 0
    try:
        while True:
            offset = get_offset(conn, OFFSET_CLOUD)
            payload: dict = {
                "timeout": 0,
                "limit": 100,
                "allowed_updates": UPDATES,
            }
            if offset is not None:
                payload["offset"] = offset
            try:
                _status, body = request_json(
                    "POST",
                    _api(token, "getUpdates", base),
                    payload=payload,
                    timeout=30,
                )
            except HttpError as exc:
                if exc.status == 401:
                    log("migrate_step", step="drain_cloud_unauthorized")
                    break
                raise
            if not isinstance(body, dict) or not body.get("ok"):
                description = ""
                if isinstance(body, dict):
                    description = str(body.get("description") or "")
                if "unauthorized" in description.lower():
                    log("migrate_step", step="drain_cloud_unauthorized")
                    break
                raise HttpError(502, description or "getUpdates failed")
            updates = body.get("result") or []
            if not updates:
                log("migrate_step", step="drain_cloud_empty", updates=total)
                break
            total += len(updates)
            log("migrate_step", step="drain_cloud_batch", updates=len(updates))
            apply_updates(conn, updates, base, OFFSET_CLOUD)
    finally:
        flush_albums(conn, force=True, api_base=base)
    return total
