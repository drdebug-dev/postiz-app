from __future__ import annotations

import argparse
import json
import shutil
import signal
import time
from pathlib import Path
from urllib.parse import urlsplit

from pipeline import config
from pipeline.collector import (
    drain_cloud,
    ensure_message_links,
    flush_albums,
    pending_albums,
    poll,
)
from pipeline.db import LOCAL_API_FLAG, OFFSET_LOCAL, delete_kv, get_kv, session, set_kv
from pipeline.generator import run_pending as generate_pending
from pipeline.http_util import HttpError, request_json
from pipeline.importer import load_export
from pipeline.log import log, safe
from pipeline.publisher import missing_covers, retry_missing_covers
from pipeline.publisher import run_pending as publish_pending


def _process() -> None:
    with session() as conn:
        ensure_message_links(conn)
        flush_albums(conn)
        generate_pending(conn)
        publish_pending(conn)


def _print_status() -> int:
    with session() as conn:
        raw_rows = conn.execute(
            "SELECT status, COUNT(*) AS c FROM raw_posts GROUP BY status ORDER BY status"
        ).fetchall()
        variant_rows = conn.execute(
            "SELECT status, COUNT(*) AS c FROM variants GROUP BY status ORDER BY status"
        ).fetchall()
        open_rows = conn.execute(
            """
            SELECT id, status, COALESCE(error, '') AS error
            FROM raw_posts
            WHERE status != 'drafted'
            ORDER BY id
            LIMIT 20
            """
        ).fetchall()
    print("raw")
    if not raw_rows:
        print("  (none)")
    for row in raw_rows:
        print(f"  {row['status']}={row['c']}")
    print("variants")
    if not variant_rows:
        print("  (none)")
    for row in variant_rows:
        print(f"  {row['status']}={row['c']}")
    if open_rows:
        print("open")
        for row in open_rows:
            error = row["error"]
            suffix = f" error={error}" if error else ""
            print(f"  id={row['id']} status={row['status']}{suffix}")
    waiting = []
    with session() as conn:
        waiting = conn.execute(
            """
            SELECT id, message_ids FROM raw_posts
            WHERE status = 'waiting_text'
            ORDER BY id
            """
        ).fetchall()
    print(f"waiting_text={len(waiting)}")
    if not waiting:
        print("  (none)")
    for row in waiting:
        try:
            ids = json.loads(row["message_ids"] or "[]")
        except json.JSONDecodeError:
            ids = []
        if not isinstance(ids, list):
            ids = []
        joined = ",".join(str(item) for item in ids)
        print(f"  id={row['id']} messages={joined}")
    return 0


def _retry(raw_id: int) -> int:
    with session() as conn:
        raw = conn.execute("SELECT * FROM raw_posts WHERE id = ?", (raw_id,)).fetchone()
        if not raw:
            log("missing", raw_id=raw_id)
            return 1
        if raw["status"] == "waiting_text":
            log("waiting_text", raw_id=raw_id, reason="still_waiting")
            return 0
        if raw["status"] == "needs_regenerate":
            log("needs_regenerate", raw_id=raw_id, reason="run regenerate")
            return 0
        conn.execute(
            """
            UPDATE variants
            SET error = NULL, attempts = 0, next_attempt_at = NULL
            WHERE raw_post_id = ? AND status != 'drafted'
            """,
            (raw_id,),
        )
        variants = conn.execute(
            "SELECT platform, status, content FROM variants WHERE raw_post_id = ?",
            (raw_id,),
        ).fetchall()
        if variants and all(row["status"] == "drafted" for row in variants):
            log("nothing_to_retry", raw_id=raw_id)
            return 0
        have = {row["platform"] for row in variants if row["content"]}
        missing = [name for name in config.platforms() if name not in have]
        status = "collected" if missing or not variants else "generated"
        conn.execute(
            """
            UPDATE raw_posts
            SET status = ?, error = NULL, attempts = 0, next_attempt_at = NULL
            WHERE id = ?
            """,
            (status, raw_id),
        )
        log("retry", raw_id=raw_id, status=status)
        generate_pending(conn)
        publish_pending(conn)
    return 0


def _regenerate(raw_id: int) -> int:
    with session() as conn:
        raw = conn.execute("SELECT id FROM raw_posts WHERE id = ?", (raw_id,)).fetchone()
        if not raw:
            log("missing", raw_id=raw_id)
            return 1
        conn.execute("DELETE FROM variants WHERE raw_post_id = ?", (raw_id,))
        conn.execute(
            """
            UPDATE raw_posts
            SET status = 'collected', error = NULL, attempts = 0, next_attempt_at = NULL
            WHERE id = ?
            """,
            (raw_id,),
        )
        log("regenerate", raw_id=raw_id)
        generate_pending(conn)
        publish_pending(conn)
    return 0


def _covers() -> int:
    with session() as conn:
        rows = missing_covers(conn)
    print("covers")
    if not rows:
        print("  (none)")
        return 0
    for row in rows:
        post_id = row["postiz_post_id"]
        suffix = f" post_id={post_id}" if post_id else ""
        print(
            f"  raw_id={row['raw_id']} variant={row['variant_id']} platform={row['platform']}{suffix}"
        )
    return 0


def _retry_cover(raw_id: int) -> int:
    with session() as conn:
        return retry_missing_covers(conn, raw_id)


def _delete(raw_id: int) -> int:
    with session() as conn:
        raw = conn.execute("SELECT id FROM raw_posts WHERE id = ?", (raw_id,)).fetchone()
        if not raw:
            log("missing", raw_id=raw_id)
            return 1
        rows = conn.execute(
            "SELECT local_path FROM media WHERE raw_post_id = ?",
            (raw_id,),
        ).fetchall()
        paths = [row["local_path"] for row in rows if row["local_path"]]
        conn.execute("DELETE FROM attachments WHERE raw_post_id = ?", (raw_id,))
        conn.execute("DELETE FROM message_links WHERE raw_post_id = ?", (raw_id,))
        conn.execute("DELETE FROM page_fetches WHERE raw_post_id = ?", (raw_id,))
        conn.execute("DELETE FROM variants WHERE raw_post_id = ?", (raw_id,))
        conn.execute("DELETE FROM media WHERE raw_post_id = ?", (raw_id,))
        conn.execute("DELETE FROM raw_posts WHERE id = ?", (raw_id,))
    root = (config.media_dir() / str(raw_id)).resolve()
    removed = 0
    for value in paths:
        path = Path(value)
        if not path.is_file():
            continue
        try:
            path.resolve().relative_to(root)
        except ValueError:
            path.unlink(missing_ok=True)
            removed += 1
    if root.is_dir():
        shutil.rmtree(root)
        removed += 1
    log("deleted", raw_id=raw_id, files=removed)
    return 0


def _migrate() -> int:
    token = config.reader_token()
    if not token:
        log("migrate_failed", detail="READER_BOT_TOKEN is empty")
        return 1
    with session() as conn:
        if get_kv(conn, LOCAL_API_FLAG) == "done":
            log("migrate_step", step="already_done")
            log(
                "migrate_note",
                detail="Polling stays on the local server. The bot cannot return to the cloud Bot API for 10 minutes after logOut",
            )
            return 0
        log("migrate_step", step="drain_cloud")
        try:
            total = drain_cloud(conn)
        except (HttpError, OSError, RuntimeError) as exc:
            log("migrate_failed", step="drain_cloud", detail=safe(exc))
            return 1
        log("migrate_step", step="drain_cloud_done", updates=total)
        log("migrate_step", step="logout")
        fresh = False
        try:
            _status, body = request_json(
                "POST",
                config.CLOUD_BOT_API + "/bot" + token + "/logOut",
                payload={},
                timeout=30,
            )
        except HttpError as exc:
            if exc.status != 401:
                log("migrate_failed", step="logout", detail=safe(exc))
                return 1
            log("migrate_step", step="logout_already")
            body = None
        if body is not None:
            fresh = isinstance(body, dict) and bool(body.get("ok"))
            if not fresh:
                description = ""
                if isinstance(body, dict):
                    description = str(body.get("description") or "")
                if "unauthorized" in description.lower():
                    log("migrate_step", step="logout_already")
                else:
                    log("migrate_failed", step="logout", detail=description or "logout_failed")
                    return 1
        if fresh:
            log(
                "migrate_step",
                step="logout_ok",
                detail="The bot cannot use the cloud Bot API again for 10 minutes",
            )
        delete_kv(conn, OFFSET_LOCAL)
        set_kv(conn, LOCAL_API_FLAG, "done")
        log("migrate_step", step="local_offset_reset")
    log("migrate_step", step="local_poll", api=urlsplit(config.telegram_api_base()).netloc)
    with session() as conn:
        ok = poll(conn, timeout=0)
    if ok:
        log("migrate_step", step="local_poll_ok")
    else:
        log("migrate_step", step="local_poll_waiting")
    log(
        "migrate_note",
        detail="The bot cannot return to the cloud Bot API for 10 minutes after logOut",
    )
    return 0


def _import(path: str) -> int:
    try:
        with session() as conn:
            inserted = load_export(path, conn)
            generate_pending(conn)
            publish_pending(conn)
    except (FileNotFoundError, ValueError, json.JSONDecodeError) as exc:
        log("import_failed", detail=safe(exc))
        return 1
    log("import_finished", inserted=inserted)
    return 0


def serve() -> int:
    stop = False

    def _stop(signum, _frame):
        nonlocal stop
        stop = True
        log("stopping", signal=signum)

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    log(
        "serve_start",
        channel=config.channel_id(),
        platforms=",".join(config.platforms()),
        api=urlsplit(config.telegram_api_base()).netloc,
    )
    config.warn_missing()
    while not stop:
        try:
            _process()
            with session() as conn:
                waiting = pending_albums(conn) > 0
                ok = poll(conn, timeout=1 if waiting else 25)
            if stop:
                break
            if not ok:
                time.sleep(15)
        except Exception as exc:
            log("loop_error", detail=safe(exc))
            time.sleep(5)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="pipeline")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve")
    sub.add_parser("status")
    retry = sub.add_parser("retry")
    retry.add_argument("id", type=int)
    regenerate = sub.add_parser("regenerate")
    regenerate.add_argument("id", type=int)
    import_cmd = sub.add_parser("import")
    import_cmd.add_argument("path")
    sub.add_parser("migrate-local-api")
    delete_cmd = sub.add_parser("delete")
    delete_cmd.add_argument("id", type=int)
    sub.add_parser("covers")
    retry_cover = sub.add_parser("retry-cover")
    retry_cover.add_argument("id", type=int)
    args = parser.parse_args(argv)
    if args.cmd == "serve":
        return serve()
    if args.cmd == "status":
        return _print_status()
    if args.cmd == "retry":
        return _retry(args.id)
    if args.cmd == "regenerate":
        return _regenerate(args.id)
    if args.cmd == "import":
        return _import(args.path)
    if args.cmd == "delete":
        return _delete(args.id)
    if args.cmd == "migrate-local-api":
        return _migrate()
    if args.cmd == "covers":
        return _covers()
    if args.cmd == "retry-cover":
        return _retry_cover(args.id)
    return 1
