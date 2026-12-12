from __future__ import annotations

import os
from pathlib import Path
from urllib.parse import urlsplit

import yaml

from pipeline.log import log_once

DEFAULT_CHANNEL = "-1005748381743"
DEFAULT_PLATFORMS = "telegram,instagram,x,linkedin"
DEFAULT_POSTIZ_URL = "http://postiz:5000/api"
CLOUD_BOT_API = "https://api.telegram.org"
DEFAULT_LOCAL_API = "http://telegram-bot-api:8081"
DEFAULT_FILE_PREFIX = "/var/lib/telegram-bot-api"


def _dir(name: str, default: str) -> Path:
    path = Path(os.environ.get(name, default))
    path.mkdir(parents=True, exist_ok=True)
    return path


def data_dir() -> Path:
    return _dir("DATA_DIR", "/data")


def media_dir() -> Path:
    return _dir("MEDIA_DIR", "/media")


def config_dir() -> Path:
    path = Path(os.environ.get("CONFIG_DIR", "/app/config"))
    if not path.is_dir():
        raise RuntimeError(f"config_dir_missing:{path}")
    return path


def _load_yaml(name: str) -> dict:
    path = config_dir() / name
    with path.open(encoding="utf-8") as handle:
        loaded = yaml.safe_load(handle) or {}
    if not isinstance(loaded, dict):
        raise RuntimeError(f"config_not_a_map:{name}")
    return loaded


def prompts() -> dict:
    return _load_yaml("prompts.yaml")


def pipeline() -> dict:
    return _load_yaml("pipeline.yaml")


def platforms() -> list[str]:
    raw = os.environ.get("PLATFORMS", "").strip() or DEFAULT_PLATFORMS
    found = []
    for item in raw.split(","):
        name = item.strip().lower()
        if name and name not in found:
            found.append(name)
    return found


def reader_token() -> str:
    return os.environ.get("READER_BOT_TOKEN", "").strip()


def telegram_api_base() -> str:
    raw = os.environ.get("TELEGRAM_API_BASE", "").strip().rstrip("/")
    return raw or CLOUD_BOT_API


def telegram_file_prefix() -> str:
    raw = os.environ.get("TELEGRAM_LOCAL_PREFIX", "").strip().rstrip("/")
    return raw or DEFAULT_FILE_PREFIX


def telegram_file_root() -> Path:
    raw = os.environ.get("TELEGRAM_LOCAL_ROOT", "").strip()
    return Path(raw or DEFAULT_FILE_PREFIX)


def channel_id() -> str:
    return os.environ.get("RAW_CHANNEL_ID", "").strip() or DEFAULT_CHANNEL


def llm() -> tuple[str, str, str]:
    base = os.environ.get("LLM_BASE_URL", "").strip().rstrip("/")
    key = os.environ.get("LLM_API_KEY", "").strip()
    model = os.environ.get("LLM_MODEL", "").strip()
    return base, key, model


def llm_ready() -> bool:
    base, key, model = llm()
    return bool(base and key and model)


def postiz() -> tuple[str, str]:
    url = os.environ.get("POSTIZ_API_URL", "").strip().rstrip("/") or DEFAULT_POSTIZ_URL
    key = os.environ.get("POSTIZ_API_KEY", "").strip()
    return url, key


def postiz_ready() -> bool:
    _url, key = postiz()
    return bool(key)


def public_media_base() -> str:
    # Origin only. A path on the env value is ignored; the upload path is kept.
    raw = os.environ.get("PUBLIC_MEDIA_BASE_URL", "").strip()
    if not raw:
        return ""
    parts = urlsplit(raw)
    if parts.scheme not in {"http", "https"} or not parts.netloc:
        return ""
    return f"{parts.scheme}://{parts.netloc}"


def warn_missing() -> None:
    if not reader_token():
        log_once("reader", "waiting", reason="READER_BOT_TOKEN is empty; collector is idle")
    if not llm_ready():
        log_once("llm", "waiting", reason="LLM env is empty; generation stays queued")
    if not postiz_ready():
        log_once("postiz", "waiting", reason="POSTIZ_API_KEY is empty; drafts stay queued")
