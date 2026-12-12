from __future__ import annotations

import ipaddress
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote, urlsplit, urlunsplit
from zoneinfo import ZoneInfo

from pipeline import config
from pipeline.collector import VIDEO_KINDS
from pipeline.http_util import HttpError, guess_type, post_file, request_json
from pipeline.log import log, log_once, safe, utcnow

ALLOWED = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".mp4"}
_COVER_HINT = "set PUBLIC_MEDIA_BASE_URL to a public https origin that serves Postiz uploads"
_COVER_MODES = {"thumbnail", "settings.thumbnail"}


def _plus(seconds: int) -> str:
    moment = datetime.now(timezone.utc) + timedelta(seconds=seconds)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _backoff(attempts: int) -> int:
    return min(3600, 30 * (2 ** min(attempts, 6)))


def _defer_publish(conn: sqlite3.Connection, reason: str) -> None:
    now = utcnow()
    conn.execute(
        """
        UPDATE variants
        SET status = 'queued', error = ?, next_attempt_at = ?
        WHERE status IN ('generated', 'queued')
          AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
          AND raw_post_id IN (SELECT id FROM raw_posts WHERE status = 'generated')
        """,
        (reason, _plus(60), now),
    )
    conn.execute(
        "UPDATE raw_posts SET error = ? WHERE status = 'generated'",
        (reason,),
    )


def _integrations() -> list[dict]:
    url, key = config.postiz()
    _status, body = request_json(
        "GET",
        url + "/public/v1/integrations",
        {"Authorization": key},
        timeout=30,
    )
    if not isinstance(body, list):
        raise HttpError(502, "integrations_not_a_list")
    return body


def _match(platform: str, integrations: list[dict]) -> dict | None:
    pipe = config.pipeline()
    cfg = (pipe.get("platforms") or {}).get(platform) or {}
    explicit = str((pipe.get("integration_ids") or {}).get(platform) or "").strip()
    enabled = [item for item in integrations if not item.get("disabled")]
    if explicit:
        for item in enabled:
            if str(item.get("id")) == explicit:
                return item
        return None
    wanted = cfg.get("identifiers") or [platform]
    by_ident: dict[str, dict] = {}
    for item in enabled:
        ident = str(item.get("identifier") or "")
        by_ident.setdefault(ident, item)
    for ident in wanted:
        if ident in by_ident:
            return by_ident[ident]
    return None


def _settings(platform: str, identifier: str) -> dict:
    pipe = config.pipeline()
    cfg = (pipe.get("platforms") or {}).get(platform) or {}
    extra = ((cfg.get("settings") or {}).get(identifier) or {})
    if not isinstance(extra, dict):
        extra = {}
    return {"__type": identifier, **extra}


def _next_slot(conn: sqlite3.Connection, platform: str, variant_id: int) -> str:
    pipe = config.pipeline()
    cfg = (pipe.get("platforms") or {}).get(platform) or {}
    slots = [str(item) for item in (cfg.get("slots") or [])]
    tz = ZoneInfo(str(pipe.get("timezone") or "Asia/Tehran"))
    taken_rows = conn.execute(
        """
        SELECT scheduled_at FROM variants
        WHERE platform = ? AND id != ? AND scheduled_at IS NOT NULL
        """,
        (platform, variant_id),
    ).fetchall()
    taken = {row["scheduled_at"] for row in taken_rows}
    now_local = datetime.now(tz)
    if not slots:
        minutes = int(pipe.get("fallback_delay_minutes") or 5)
        moment = datetime.now(timezone.utc) + timedelta(minutes=minutes)
        return moment.strftime("%Y-%m-%dT%H:%M:%S.000Z")
    parsed = []
    for slot in slots:
        hour, minute = slot.split(":")
        parsed.append((int(hour), int(minute)))
    for day in range(0, 120):
        base = (now_local + timedelta(days=day)).date()
        for hour, minute in parsed:
            local = datetime(base.year, base.month, base.day, hour, minute, tzinfo=tz)
            if local <= now_local + timedelta(seconds=30):
                continue
            iso = local.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
            if iso not in taken:
                return iso
    raise RuntimeError("no_slot")


def _upload(path: Path) -> dict:
    url, key = config.postiz()
    content = path.read_bytes()
    _status, body = post_file(
        url + "/public/v1/upload",
        {"Authorization": key},
        path.name,
        content,
        guess_type(path.name),
    )
    if not isinstance(body, dict) or not body.get("id") or not body.get("path"):
        raise HttpError(502, "upload_missing_id")
    return body


def _media_policy(platform: str) -> dict:
    media = config.pipeline().get("media") or {}
    default = media.get("default") if isinstance(media.get("default"), dict) else {}
    specific = media.get(platform) if isinstance(media.get(platform), dict) else {}
    merged = {
        "with_video": ["main"],
        "photos": ["main", "gallery"],
        "cover_as": "omit",
    }
    merged.update(default)
    merged.update(specific)
    return merged


def _is_video(row: sqlite3.Row) -> bool:
    kind = row["kind"] or ""
    if kind in VIDEO_KINDS:
        return True
    if kind == "photo":
        return False
    return Path(row["local_path"] or "").suffix.lower() in {".mp4", ".mov", ".m4v", ".webm"}


def _thumbnail_ok(path: str) -> bool:
    # MediaDto.thumbnail is @IsUrl() with require_tld. A localhost or
    # single-label Docker host fails that check and Postiz rejects the draft.
    parts = urlsplit(path)
    host = (parts.hostname or "").lower().rstrip(".")
    if parts.scheme not in {"http", "https"} or not host or host == "localhost":
        return False
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return "." in host
    return True


def _rewrite_origin(path: str, origin: str) -> str:
    parts = urlsplit(path)
    base = urlsplit(origin)
    if parts.scheme in {"http", "https"}:
        kept = parts.path or "/"
        query = parts.query
        fragment = parts.fragment
    else:
        kept = path if path.startswith("/") else "/" + path
        query = ""
        fragment = ""
    if not kept.startswith("/"):
        kept = "/" + kept
    return urlunsplit((base.scheme, base.netloc, kept, query, fragment))


def resolve_cover_url(path: str) -> str | None:
    if _thumbnail_ok(path):
        return path
    origin = config.public_media_base()
    if not origin:
        return None
    rewritten = _rewrite_origin(path, origin)
    if _thumbnail_ok(rewritten):
        return rewritten
    return None


def _cover_rejected(raw_id: int, platform: str) -> None:
    log(
        "cover_not_attached",
        raw_id=raw_id,
        platform=platform,
        reason="thumbnail_url_not_accepted",
    )
    log_once("public-media-base", "hint", detail=_COVER_HINT)


def _usable(raw_id: int, rows: list[sqlite3.Row]) -> list[sqlite3.Row]:
    found = []
    for row in rows:
        local = row["local_path"]
        if not local or row["error"]:
            continue
        path = Path(local)
        if path.suffix.lower() not in ALLOWED:
            log("media_not_attached", raw_id=raw_id, file=path.name, reason="extension")
            continue
        found.append(row)
    return found


def _select(raw_id: int, rows: list[sqlite3.Row], platform: str):
    policy = _media_policy(platform)
    usable = _usable(raw_id, rows)
    videos = [row for row in usable if _is_video(row)]
    cover = next((row for row in usable if (row["role"] or "") == "cover"), None)
    if videos:
        wanted = {str(item) for item in (policy.get("with_video") or ["main"])}
        if any(row["role"] for row in videos):
            chosen = [row for row in videos if (row["role"] or "") in wanted]
        else:
            chosen = videos[:1]
        if not chosen:
            chosen = videos[:1]
        return chosen, cover, str(policy.get("cover_as") or "omit")
    wanted = {str(item) for item in (policy.get("photos") or ["main", "gallery"])}
    photos = []
    for row in usable:
        role = row["role"] or ""
        if role == "cover" or _is_video(row):
            continue
        if role and role not in wanted:
            continue
        photos.append(row)
    return photos, None, "omit"


def _ensure_uploaded(conn: sqlite3.Connection, row: sqlite3.Row) -> dict:
    if row["postiz_id"] and row["postiz_path"]:
        return {"id": row["postiz_id"], "path": row["postiz_path"]}
    uploaded = _upload(Path(row["local_path"]))
    conn.execute(
        "UPDATE media SET postiz_id = ?, postiz_path = ? WHERE id = ?",
        (uploaded["id"], uploaded["path"], row["id"]),
    )
    return {"id": uploaded["id"], "path": uploaded["path"]}


def _cover_target(conn: sqlite3.Connection, raw_id: int, platform: str) -> dict | None:
    rows = conn.execute(
        "SELECT * FROM media WHERE raw_post_id = ? ORDER BY id",
        (raw_id,),
    ).fetchall()
    chosen, cover, cover_as = _select(raw_id, list(rows), platform)
    if cover is None or cover_as not in _COVER_MODES:
        return None
    if not any(_is_video(row) for row in chosen):
        return None
    return {
        "cover_as": cover_as,
        "path": str(cover["postiz_path"] or ""),
        "postiz_id": str(cover["postiz_id"] or ""),
        "media_id": int(cover["id"]),
    }


def _images(conn: sqlite3.Connection, raw_id: int, platform: str) -> tuple[list[dict], dict | None, str]:
    rows = conn.execute(
        "SELECT * FROM media WHERE raw_post_id = ? ORDER BY id",
        (raw_id,),
    ).fetchall()
    chosen, cover, cover_as = _select(raw_id, list(rows), platform)
    resolved = None
    cover_media = None
    cover_state = "none"
    if (
        cover is not None
        and cover_as in _COVER_MODES
        and any(_is_video(row) for row in chosen)
    ):
        cover_media = _ensure_uploaded(conn, cover)
        resolved = resolve_cover_url(str(cover_media["path"]))
        if resolved:
            cover_state = "attached"
            log("cover_attached", raw_id=raw_id, platform=platform, via=cover_as)
        else:
            cover_state = "skipped"
            _cover_rejected(raw_id, platform)
    images = []
    thumb_done = False
    for row in chosen:
        item = _ensure_uploaded(conn, row)
        if resolved and cover_as == "thumbnail" and _is_video(row) and not thumb_done:
            thumb_done = True
            item["thumbnail"] = resolved
        images.append(item)
    attached = None
    if resolved and cover_media and cover_as == "settings.thumbnail":
        attached = {"id": cover_media["id"], "path": resolved}
    return images, attached, cover_state


def missing_covers(conn: sqlite3.Connection, raw_id: int | None = None) -> list[dict]:
    sql = "SELECT * FROM variants WHERE status = 'drafted'"
    args: list[object] = []
    if raw_id is not None:
        sql += " AND raw_post_id = ?"
        args.append(raw_id)
    sql += " ORDER BY raw_post_id, id"
    found = []
    for variant in conn.execute(sql, args):
        state = variant["cover_status"]
        if state in {"attached", "none"}:
            continue
        target = _cover_target(conn, int(variant["raw_post_id"]), str(variant["platform"]))
        if not target:
            continue
        if state != "skipped" and _thumbnail_ok(target["path"]):
            continue
        found.append(
            {
                "raw_id": int(variant["raw_post_id"]),
                "variant_id": int(variant["id"]),
                "platform": str(variant["platform"]),
                "postiz_post_id": str(variant["postiz_post_id"] or ""),
                "path": target["path"],
            }
        )
    return found


def _delete_draft(post_id: str) -> None:
    url, key = config.postiz()
    request_json(
        "DELETE",
        url + "/public/v1/posts/" + quote(post_id, safe=""),
        {"Authorization": key},
        timeout=60,
    )


def _cover_retry_ready(path: str) -> bool:
    if path and resolve_cover_url(path):
        return True
    return not path and bool(config.public_media_base())


def retry_missing_covers(conn: sqlite3.Connection, raw_id: int) -> int:
    raw = conn.execute("SELECT * FROM raw_posts WHERE id = ?", (raw_id,)).fetchone()
    if not raw:
        log("missing", raw_id=raw_id)
        return 1
    if raw["status"] not in {"drafted", "generated"}:
        log("retry_cover_skipped", raw_id=raw_id, status=raw["status"])
        return 0
    gaps = missing_covers(conn, raw_id)
    if not gaps:
        log("covers_none", raw_id=raw_id)
        return 0
    if not config.postiz_ready():
        config.warn_missing()
        log("retry_cover_skipped", raw_id=raw_id, reason="postiz_not_configured")
        return 0
    ready = []
    for gap in gaps:
        if _cover_retry_ready(gap["path"]):
            ready.append(gap)
            continue
        _cover_rejected(raw_id, gap["platform"])
    if not ready:
        return 0
    reset_ids = []
    for gap in ready:
        post_id = gap["postiz_post_id"]
        if post_id:
            try:
                _delete_draft(post_id)
            except HttpError as exc:
                if exc.status != 404:
                    log(
                        "retry_cover_failed",
                        raw_id=raw_id,
                        platform=gap["platform"],
                        detail=safe(exc),
                    )
                    continue
            log("draft_deleted", raw_id=raw_id, platform=gap["platform"], post_id=post_id)
        reset_ids.append(gap["variant_id"])
    if not reset_ids:
        return 1
    for variant_id in reset_ids:
        conn.execute(
            """
            UPDATE variants
            SET status = 'generated',
                error = NULL,
                attempts = 0,
                next_attempt_at = NULL,
                postiz_post_id = NULL,
                cover_status = NULL
            WHERE id = ?
            """,
            (variant_id,),
        )
    conn.execute(
        """
        UPDATE raw_posts
        SET status = 'generated', error = NULL, next_attempt_at = NULL
        WHERE id = ?
        """,
        (raw_id,),
    )
    conn.commit()
    # Recreate drafts only. run_pending always sends type=draft.
    run_pending(conn)
    log("retry_cover", raw_id=raw_id, variants=len(reset_ids))
    return 0


def _post_id(body: object) -> str:
    if isinstance(body, list) and body and isinstance(body[0], dict):
        return str(body[0].get("postId") or "")
    if isinstance(body, dict):
        return str(body.get("postId") or body.get("id") or "")
    return ""


def _refresh_raw(conn: sqlite3.Connection, raw_id: int) -> None:
    rows = conn.execute(
        "SELECT status, error FROM variants WHERE raw_post_id = ?",
        (raw_id,),
    ).fetchall()
    statuses = {row["status"] for row in rows}
    if statuses and statuses <= {"drafted"}:
        conn.execute(
            """
            UPDATE raw_posts
            SET status = 'drafted', error = NULL, next_attempt_at = NULL
            WHERE id = ?
            """,
            (raw_id,),
        )
        log("drafted", raw_id=raw_id)
        return
    error = next((row["error"] for row in rows if row["error"]), None)
    conn.execute(
        "UPDATE raw_posts SET status = 'generated', error = ? WHERE id = ?",
        (error, raw_id),
    )


def run_pending(conn: sqlite3.Connection) -> None:
    if not config.postiz_ready():
        config.warn_missing()
        _defer_publish(conn, "postiz_not_configured")
        return

    now = utcnow()
    raws = conn.execute(
        "SELECT id FROM raw_posts WHERE status = 'generated' ORDER BY id"
    ).fetchall()
    if not raws:
        return
    try:
        integrations = _integrations()
    except HttpError as exc:
        log("postiz_error", detail=safe(exc))
        _defer_publish(conn, safe(exc))
        return

    for raw in raws:
        variants = conn.execute(
            """
            SELECT * FROM variants
            WHERE raw_post_id = ?
              AND status IN ('generated', 'queued')
              AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
            ORDER BY id
            """,
            (raw["id"], now),
        ).fetchall()
        for variant in variants:
            platform = variant["platform"]
            integration = _match(platform, integrations)
            if not integration:
                conn.execute(
                    """
                    UPDATE variants
                    SET status = 'queued', error = 'no_integration', next_attempt_at = ?
                    WHERE id = ?
                    """,
                    (_plus(60), variant["id"]),
                )
                log_once(
                    f"no-integration-{raw['id']}-{platform}",
                    "queued",
                    raw_id=raw["id"],
                    platform=platform,
                    reason="no_integration",
                )
                conn.commit()
                continue
            try:
                images, cover_settings, cover_state = _images(conn, raw["id"], platform)
                content = (variant["content"] or "").strip()
                if not content and not images:
                    raise ValueError("empty_content")
                when = variant["scheduled_at"]
                if not when or when <= utcnow():
                    when = _next_slot(conn, platform, variant["id"])
                    conn.execute(
                        "UPDATE variants SET scheduled_at = ? WHERE id = ?",
                        (when, variant["id"]),
                    )
                identifier = str(integration.get("identifier") or platform)
                settings = _settings(platform, identifier)
                if cover_settings:
                    settings["thumbnail"] = cover_settings
                if identifier == "youtube" and not str(settings.get("title") or "").strip():
                    line = next(
                        (piece.strip() for piece in content.splitlines() if piece.strip()),
                        "",
                    )
                    settings["title"] = (line or "wpland")[:100]
                    settings.setdefault("type", "public")
                    settings.setdefault("selfDeclaredMadeForKids", "no")
                payload = {
                    "type": "draft",
                    "date": when,
                    "shortLink": False,
                    "tags": [],
                    "posts": [
                        {
                            "integration": {"id": integration["id"]},
                            "value": [{"content": content, "image": images}],
                            "settings": settings,
                        }
                    ],
                }
                url, key = config.postiz()
                _status, body = request_json(
                    "POST",
                    url + "/public/v1/posts",
                    {"Authorization": key},
                    payload,
                    timeout=60,
                )
                conn.execute(
                    """
                    UPDATE variants
                    SET status = 'drafted',
                        error = NULL,
                        next_attempt_at = NULL,
                        integration_id = ?,
                        integration_identifier = ?,
                        postiz_post_id = ?,
                        scheduled_at = ?,
                        cover_status = ?
                    WHERE id = ?
                    """,
                    (
                        integration["id"],
                        identifier,
                        _post_id(body),
                        when,
                        cover_state,
                        variant["id"],
                    ),
                )
                log(
                    "draft_created",
                    raw_id=raw["id"],
                    platform=platform,
                    integration=identifier,
                    post_id=_post_id(body),
                )
                conn.commit()
            except (HttpError, ValueError, OSError, RuntimeError) as exc:
                attempts = int(variant["attempts"]) + 1
                conn.execute(
                    """
                    UPDATE variants
                    SET status = 'generated',
                        error = ?,
                        attempts = ?,
                        next_attempt_at = ?,
                        scheduled_at = NULL
                    WHERE id = ?
                    """,
                    (safe(exc), attempts, _plus(_backoff(attempts)), variant["id"]),
                )
                log(
                    "publish_failed",
                    raw_id=raw["id"],
                    platform=platform,
                    detail=safe(exc),
                )
                conn.commit()
        _refresh_raw(conn, raw["id"])
        conn.commit()
