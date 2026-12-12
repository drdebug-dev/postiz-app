from __future__ import annotations

import json
import re
import sqlite3
from datetime import datetime, timedelta, timezone

from pipeline import config
from pipeline.collector import post_copy
from pipeline.http_util import HttpError, request_json
from pipeline.log import log, safe, utcnow
from pipeline.pages import context_for
from pipeline.pages import extract_urls as _page_urls

_URL_ANY = re.compile(r"https?://\S+", re.IGNORECASE)
_NON_ENGLISH = re.compile(r"[\u0600-\u06FF]")
_LINK_IN_BIO = re.compile(r"link in bio", re.IGNORECASE)

_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)
_TAG_LINE = re.compile(r"^(?:#\S+\s*)+$")


def _plus(seconds: int) -> str:
    moment = datetime.now(timezone.utc) + timedelta(seconds=seconds)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _backoff(attempts: int) -> int:
    return min(3600, 30 * (2 ** min(attempts, 6)))


def _message_text(content: object) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                parts.append(str(item.get("text") or ""))
        return "".join(parts)
    return str(content or "")


def _parse_payload(content: str) -> dict:
    cleaned = _FENCE.sub("", content.strip())
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start >= 0 and end > start:
        cleaned = cleaned[start : end + 1]
    parsed = json.loads(cleaned)
    if not isinstance(parsed, dict):
        raise ValueError("llm_json_not_object")
    return parsed


def _hashtags(value: object) -> list[str]:
    if isinstance(value, str):
        value = value.split()
    if not isinstance(value, list):
        return []
    tags = []
    for item in value:
        tag = str(item).strip()
        if not tag:
            continue
        if not tag.startswith("#"):
            tag = "#" + tag.replace(" ", "")
        if tag not in tags:
            tags.append(tag)
    return tags


def _strip_tag_lines(text: str) -> str:
    lines = text.splitlines()
    while lines and not lines[-1].strip():
        lines.pop()
    while lines and _TAG_LINE.match(lines[-1].strip()):
        lines.pop()
        while lines and not lines[-1].strip():
            lines.pop()
    return "\n".join(lines).strip()


def compose(text: str, hashtags: list[str], max_chars: int) -> str:
    body = _strip_tag_lines(text or "")
    tags = list(hashtags)
    while True:
        suffix = " ".join(tags)
        merged = f"{body}\n\n{suffix}".strip() if body and suffix else (body or suffix)
        if not max_chars or len(merged) <= max_chars:
            return merged
        if tags:
            tags.pop()
            continue
        return body[:max_chars].rstrip()


def _instagram_links(content: str, max_chars: int) -> str:
    stripped = _URL_ANY.sub("", content)
    stripped = re.sub(r"[ \t]{2,}", " ", stripped)
    stripped = re.sub(r"\n{3,}", "\n\n", stripped).strip()
    if not _LINK_IN_BIO.search(stripped):
        extra = "Link in bio."
        candidate = f"{stripped}\n\n{extra}".strip() if stripped else extra
        if not max_chars or len(candidate) <= max_chars:
            stripped = candidate
    if max_chars and len(stripped) > max_chars:
        stripped = stripped[:max_chars].rstrip()
    return stripped


def _require_english(*parts: str) -> None:
    for part in parts:
        if part and _NON_ENGLISH.search(part):
            raise ValueError("non_english_output")


def _with_brand_tag(tags: list[str], brand: str) -> list[str]:
    wanted = "#" + brand.lstrip("#")
    rest = [tag for tag in tags if tag.lower() != wanted.lower()]
    return [wanted, *rest]


def _media_summary(conn: sqlite3.Connection, raw_id: int) -> str:
    rows = conn.execute(
        "SELECT kind, role, error FROM media WHERE raw_post_id = ?",
        (raw_id,),
    ).fetchall()
    counts: dict[str, int] = {}
    roles: list[str] = []
    for row in rows:
        if row["error"]:
            continue
        counts[row["kind"] or "file"] = counts.get(row["kind"] or "file", 0) + 1
        if row["role"] and row["role"] not in roles:
            roles.append(row["role"])
    if not counts:
        return "no media"
    summary = ", ".join(f"{count} {kind}" for kind, count in counts.items())
    if roles:
        summary += " (roles: " + ", ".join(roles) + ")"
    return summary


def _chat(system: str, user: str) -> str:
    base, key, model = config.llm()
    url = base if base.endswith("/chat/completions") else base + "/chat/completions"
    headers = {"Authorization": f"Bearer {key}"}
    messages = [
        {"role": "system", "content": system},
        {"role": "user", "content": user},
    ]
    payload = {
        "model": model,
        "messages": messages,
        "temperature": 0.4,
        "response_format": {"type": "json_object"},
    }
    try:
        _status, body = request_json("POST", url, headers, payload, timeout=120)
    except HttpError as exc:
        if exc.status not in (400, 422):
            raise
        payload.pop("response_format", None)
        _status, body = request_json("POST", url, headers, payload, timeout=120)
    if not isinstance(body, dict):
        raise ValueError("llm_body")
    choices = body.get("choices") or []
    if not choices:
        raise ValueError("llm_no_choices")
    message = choices[0].get("message") or {}
    return _message_text(message.get("content"))


def _defer_all(conn: sqlite3.Connection, reason: str) -> None:
    now = utcnow()
    conn.execute(
        """
        UPDATE raw_posts
        SET error = ?, next_attempt_at = ?
        WHERE status = 'collected'
          AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
        """,
        (reason, _plus(60), now),
    )


def run_pending(conn: sqlite3.Connection) -> None:
    if not config.llm_ready():
        config.warn_missing()
        _defer_all(conn, "llm_not_configured")
        return

    prompt_file = config.prompts()
    now = utcnow()
    rows = conn.execute(
        """
        SELECT * FROM raw_posts
        WHERE status = 'collected'
          AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
        ORDER BY id
        """,
        (now,),
    ).fetchall()
    brand = str(prompt_file.get("brand") or "wpland")
    language = str(prompt_file.get("language") or "fa")
    system = str(prompt_file.get("system") or "").format(brand=brand, language=language)
    platform_prompts = prompt_file.get("platforms") or {}

    for raw in rows:
        done = {
            row["platform"]
            for row in conn.execute(
                "SELECT platform FROM variants WHERE raw_post_id = ?",
                (raw["id"],),
            )
        }
        failed = False
        detail = ""
        text, entities = post_copy(conn, raw)
        if not text.strip() and not _page_urls(text, entities):
            conn.execute(
                """
                UPDATE raw_posts
                SET status = 'waiting_text', error = NULL, next_attempt_at = NULL
                WHERE id = ? AND status = 'collected'
                """,
                (raw["id"],),
            )
            log("waiting_text", raw_id=raw["id"], reason="no_text")
            conn.commit()
            continue
        page_block, had_links = context_for(conn, raw["id"], text, entities)
        for platform in config.platforms():
            if platform in done:
                continue
            spec = platform_prompts.get(platform) or {}
            max_chars = int(spec.get("max_chars") or 1000)
            source = text[:12000]
            user = (
                f"Raw text:\n{source or 'No text'}\n\n"
                f"Product context:\n{page_block or 'No page was fetched'}\n\n"
                f"Media: {_media_summary(conn, raw['id'])}\n"
                f"Platform: {platform}\n"
                f"Maximum characters for the final text including hashtags: {max_chars}\n"
                f"Tone: {spec.get('tone') or 'clear'}\n"
                f"Hashtag rule: {spec.get('hashtags') or 'few'}\n"
                f"{spec.get('instructions') or ''}\n"
                "Write the title, caption and hashtags in English only, even if the raw text is Persian."
            )
            try:
                parsed = _parse_payload(_chat(system, user))
                caption = str(parsed.get("text") or "").strip()
                tags = _hashtags(parsed.get("hashtags"))
                if platform == "instagram":
                    tags = _with_brand_tag(tags, brand)
                notes = str(parsed.get("notes") or "").strip()
                content = compose(caption, tags, max_chars)
                if platform == "instagram" and had_links:
                    content = _instagram_links(content, max_chars)
                if not content:
                    raise ValueError("empty_generation")
                _require_english(caption, " ".join(tags), content)
                conn.execute(
                    """
                    INSERT INTO variants(
                      raw_post_id, platform, text, hashtags, notes, content, status
                    ) VALUES (?, ?, ?, ?, ?, ?, 'generated')
                    """,
                    (
                        raw["id"],
                        platform,
                        caption,
                        json.dumps(tags, ensure_ascii=False),
                        notes,
                        content,
                    ),
                )
                log("generated", raw_id=raw["id"], platform=platform)
                conn.commit()
            except (HttpError, ValueError, json.JSONDecodeError, KeyError) as exc:
                failed = True
                detail = safe(exc)
                log("generate_failed", raw_id=raw["id"], platform=platform, detail=detail)
                break
        if failed:
            attempts = int(raw["attempts"]) + 1
            conn.execute(
                """
                UPDATE raw_posts
                SET error = ?, attempts = ?, next_attempt_at = ?
                WHERE id = ?
                """,
                (detail or "generate_failed", attempts, _plus(_backoff(attempts)), raw["id"]),
            )
            conn.commit()
            continue
        conn.execute(
            """
            UPDATE raw_posts
            SET status = 'generated', error = NULL, next_attempt_at = NULL
            WHERE id = ?
            """,
            (raw["id"],),
        )
        log("ready", raw_id=raw["id"])
        conn.commit()
