from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager

from pipeline.config import data_dir

SCHEMA = """
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS raw_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_ids TEXT NOT NULL,
  media_group_id TEXT,
  text TEXT NOT NULL DEFAULT '',
  entities TEXT NOT NULL DEFAULT '[]',
  message_date TEXT,
  caption_message_id INTEGER,
  status TEXT NOT NULL,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  raw_post_id INTEGER NOT NULL REFERENCES raw_posts(id),
  kind TEXT,
  role TEXT,
  file_name TEXT,
  local_path TEXT,
  bytes INTEGER,
  error TEXT,
  postiz_id TEXT,
  postiz_path TEXT
);
CREATE TABLE IF NOT EXISTS variants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  raw_post_id INTEGER NOT NULL REFERENCES raw_posts(id),
  platform TEXT NOT NULL,
  text TEXT,
  hashtags TEXT,
  notes TEXT,
  content TEXT,
  status TEXT NOT NULL,
  integration_id TEXT,
  integration_identifier TEXT,
  postiz_post_id TEXT,
  scheduled_at TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  cover_status TEXT,
  UNIQUE(raw_post_id, platform)
);
CREATE TABLE IF NOT EXISTS page_cache (
  url TEXT PRIMARY KEY,
  title TEXT,
  description TEXT,
  price TEXT,
  text TEXT,
  og TEXT NOT NULL DEFAULT '{}',
  fetched_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS page_fetches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  raw_post_id INTEGER NOT NULL REFERENCES raw_posts(id),
  url TEXT NOT NULL,
  error TEXT,
  fetched_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  raw_post_id INTEGER NOT NULL REFERENCES raw_posts(id),
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  entities TEXT NOT NULL DEFAULT '[]',
  received_at TEXT NOT NULL,
  UNIQUE(chat_id, message_id)
);
CREATE TABLE IF NOT EXISTS orphan_texts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  entities TEXT NOT NULL DEFAULT '[]',
  message_date TEXT,
  received_at TEXT NOT NULL,
  UNIQUE(chat_id, message_id)
);
CREATE TABLE IF NOT EXISTS message_links (
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  raw_post_id INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);
CREATE TABLE IF NOT EXISTS album_parts (
  chat_id TEXT NOT NULL,
  media_group_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  update_id INTEGER NOT NULL,
  payload TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);
"""


def _ensure(conn: sqlite3.Connection) -> None:
    media_cols = {row["name"] for row in conn.execute("PRAGMA table_info(media)")}
    if "role" not in media_cols:
        conn.execute("ALTER TABLE media ADD COLUMN role TEXT")
    if "bytes" not in media_cols:
        conn.execute("ALTER TABLE media ADD COLUMN bytes INTEGER")
    raw_cols = {row["name"] for row in conn.execute("PRAGMA table_info(raw_posts)")}
    if "caption_message_id" not in raw_cols:
        conn.execute("ALTER TABLE raw_posts ADD COLUMN caption_message_id INTEGER")
    variant_cols = {row["name"] for row in conn.execute("PRAGMA table_info(variants)")}
    if "cover_status" not in variant_cols:
        conn.execute("ALTER TABLE variants ADD COLUMN cover_status TEXT")


def connect() -> sqlite3.Connection:
    path = data_dir() / "pipeline.sqlite"
    conn = sqlite3.connect(path, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.executescript(SCHEMA)
    _ensure(conn)
    return conn


@contextmanager
def session() -> Iterator[sqlite3.Connection]:
    conn = connect()
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


OFFSET_CLOUD = "telegram_offset"
OFFSET_LOCAL = "telegram_offset_local"
LOCAL_API_FLAG = "telegram_local_api"


def get_kv(conn: sqlite3.Connection, key: str) -> str | None:
    row = conn.execute("SELECT value FROM kv WHERE key = ?", (key,)).fetchone()
    if not row:
        return None
    return str(row["value"])


def set_kv(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute(
        "INSERT INTO kv(key, value) VALUES(?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, value),
    )


def delete_kv(conn: sqlite3.Connection, key: str) -> None:
    conn.execute("DELETE FROM kv WHERE key = ?", (key,))


def offset_storage_key(conn: sqlite3.Connection) -> str:
    if get_kv(conn, LOCAL_API_FLAG) == "done":
        return OFFSET_LOCAL
    return OFFSET_CLOUD


def get_offset(conn: sqlite3.Connection, key: str | None = None) -> int | None:
    raw = get_kv(conn, key or offset_storage_key(conn))
    if raw is None:
        return None
    return int(raw)


def set_offset(conn: sqlite3.Connection, offset: int, key: str | None = None) -> None:
    set_kv(conn, key or offset_storage_key(conn), str(offset))


def insert_raw(
    conn: sqlite3.Connection,
    dedupe_key: str,
    source: str,
    chat_id: str,
    message_ids: list[int],
    media_group_id: str | None,
    text: str,
    entities: list,
    message_date: str | None,
    created_at: str,
    status: str = "collected",
) -> int | None:
    cursor = conn.execute(
        """
        INSERT OR IGNORE INTO raw_posts(
          dedupe_key, source, chat_id, message_ids, media_group_id,
          text, entities, message_date, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            dedupe_key,
            source,
            chat_id,
            json.dumps(message_ids),
            media_group_id,
            text,
            json.dumps(entities, ensure_ascii=False),
            message_date,
            status,
            created_at,
        ),
    )
    if cursor.rowcount == 0:
        return None
    return int(cursor.lastrowid)
