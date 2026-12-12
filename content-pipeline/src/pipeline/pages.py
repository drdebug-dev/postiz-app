from __future__ import annotations

import ipaddress
import json
import re
import socket
import sqlite3
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit, urlunsplit

from pipeline import config
from pipeline.http_util import HttpError
from pipeline.log import log, safe, utcnow

_URL = re.compile(r"https?://[^\s<>\"')\]]+", re.IGNORECASE)
_TRAIL = ".,);]>'\"»"
_SPACE = re.compile(r"\s+")
_CHARSET = re.compile(br"charset=[\"']?([\w-]+)", re.IGNORECASE)


def extract_urls(text: str, entities: object) -> list[str]:
    found: list[str] = []

    def add(value: str) -> None:
        cleaned = value.strip().rstrip(_TRAIL)
        if not cleaned.startswith(("http://", "https://")):
            return
        parts = urlsplit(cleaned)
        if parts.scheme not in {"http", "https"} or not parts.netloc:
            return
        key = urlunsplit(
            (parts.scheme.lower(), parts.netloc.lower(), parts.path, parts.query, "")
        )
        if key not in found:
            found.append(key)

    for match in _URL.findall(text or ""):
        add(match)
    if isinstance(entities, list):
        for entity in entities:
            if not isinstance(entity, dict):
                continue
            url = entity.get("url")
            kind = str(entity.get("type") or "")
            if url and kind in {"text_link", "url"}:
                add(str(url))
    limit = int((config.pipeline().get("page_fetch") or {}).get("max_urls") or 5)
    return found[:limit]


def _public(url: str) -> None:
    parts = urlsplit(url)
    host = (parts.hostname or "").lower().rstrip(".")
    if not host or host in {"localhost"} or host.endswith(".local") or host.endswith(".internal"):
        raise ValueError("blocked_host")
    try:
        infos = socket.getaddrinfo(host, None)
    except socket.gaierror as exc:
        raise ValueError("dns_failed") from exc
    addresses = {item[4][0] for item in infos}
    if not addresses:
        raise ValueError("dns_failed")
    for address in addresses:
        ip = ipaddress.ip_address(address)
        if not ip.is_global:
            raise ValueError("blocked_address")


def _opener():
    import urllib.request

    class Handler(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None

    return urllib.request.build_opener(Handler)


def _decode(raw: bytes, content_type: str) -> str:
    charset = ""
    if "charset=" in content_type.lower():
        charset = content_type.lower().split("charset=", 1)[1].split(";", 1)[0].strip(" \"'")
    if not charset:
        match = _CHARSET.search(raw[:4000])
        if match:
            charset = match.group(1).decode("ascii", errors="ignore")
    return raw.decode(charset or "utf-8", errors="replace")


class _PageParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.skip = 0
        self.in_title = False
        self.in_article = 0
        self.in_ld = False
        self.title_parts: list[str] = []
        self.article: list[str] = []
        self.body: list[str] = []
        self.metas: list[dict[str, str]] = []
        self.ld: list[str] = []
        self._ld: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr = {key.lower(): (value or "") for key, value in attrs}
        if tag in {"script", "style", "noscript", "svg", "iframe"}:
            self.skip += 1
        if tag == "title":
            self.in_title = True
        if tag in {"article", "main"}:
            self.in_article += 1
        if tag == "script" and "ld+json" in attr.get("type", ""):
            self.in_ld = True
            self._ld = []
        if tag == "meta":
            self.metas.append(attr)

    def handle_endtag(self, tag: str) -> None:
        if tag in {"script", "style", "noscript", "svg", "iframe"} and self.skip:
            self.skip -= 1
        if tag == "title":
            self.in_title = False
        if tag in {"article", "main"} and self.in_article:
            self.in_article -= 1
        if tag == "script" and self.in_ld:
            self.ld.append("".join(self._ld))
            self.in_ld = False

    def handle_data(self, data: str) -> None:
        if self.in_ld:
            self._ld.append(data)
        if self.in_title and not self.skip:
            self.title_parts.append(data)
        if self.skip:
            return
        if self.in_article:
            self.article.append(data)
        else:
            self.body.append(data)


def _collapse(parts: list[str]) -> str:
    return _SPACE.sub(" ", " ".join(part.strip() for part in parts if part and part.strip())).strip()


def _meta(metas: list[dict[str, str]], *names: str) -> str:
    wanted = {name.lower() for name in names}
    for meta in metas:
        key = (meta.get("property") or meta.get("name") or meta.get("itemprop") or "").lower()
        if key in wanted:
            content = meta.get("content", "").strip()
            if content:
                return content
    return ""


def _og(metas: list[dict[str, str]]) -> dict[str, str]:
    found: dict[str, str] = {}
    for meta in metas:
        key = (meta.get("property") or meta.get("name") or "").lower()
        if not key.startswith("og:"):
            continue
        content = meta.get("content", "").strip()
        if content and key not in found:
            found[key] = content
    return found


def _price_ld(node: object) -> str:
    if isinstance(node, list):
        for item in node:
            found = _price_ld(item)
            if found:
                return found
        return ""
    if not isinstance(node, dict):
        return ""
    graph = node.get("@graph")
    if graph:
        found = _price_ld(graph)
        if found:
            return found
    offers = node.get("offers")
    if isinstance(offers, list) and offers:
        offers = offers[0]
    if isinstance(offers, dict):
        amount = offers.get("price")
        if amount in (None, ""):
            amount = offers.get("lowPrice")
        if amount not in (None, ""):
            currency = str(offers.get("priceCurrency") or "").strip()
            return f"{amount} {currency}".strip()
    return ""


def _price(metas: list[dict[str, str]], ld_raw: list[str]) -> str:
    amount = _meta(metas, "product:price:amount", "og:price:amount", "price")
    if amount:
        currency = _meta(metas, "product:price:currency", "og:price:currency", "priceCurrency")
        return f"{amount} {currency}".strip()
    for raw in ld_raw:
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            continue
        found = _price_ld(parsed)
        if found:
            return found
    return ""


def parse_html(raw: bytes, content_type: str, limit: int) -> dict:
    text = _decode(raw, content_type)
    parser = _PageParser()
    parser.feed(text)
    og = _og(parser.metas)
    title = (og.get("og:title") or _collapse(parser.title_parts)).strip()
    description = (og.get("og:description") or _meta(parser.metas, "description")).strip()
    article = _collapse(parser.article)
    body = _collapse(parser.body)
    main = article or body
    if limit > 0:
        main = main[:limit]
    return {
        "title": title[:500],
        "description": description[:1000],
        "price": _price(parser.metas, parser.ld)[:80],
        "text": main,
        "og": og,
    }


def _settings() -> dict:
    raw = config.pipeline().get("page_fetch") or {}
    return {
        "timeout": int(raw.get("timeout_seconds") or 15),
        "max_bytes": int(raw.get("max_bytes") or 1_500_000),
        "max_redirects": int(raw.get("max_redirects") or 5),
        "user_agent": str(raw.get("user_agent") or "wpland-content-pipeline/1.0"),
        "text_chars": int(raw.get("text_chars") or 8000),
    }


def fetch_page(url: str) -> dict:
    import urllib.error
    import urllib.request

    settings = _settings()
    opener = _opener()
    current = url
    last_error = "fetch_failed"
    for _hop in range(settings["max_redirects"] + 1):
        _public(current)
        request = urllib.request.Request(
            current,
            headers={
                "User-Agent": settings["user_agent"],
                "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
            },
            method="GET",
        )
        try:
            with opener.open(request, timeout=settings["timeout"]) as response:
                content_type = str(response.headers.get("Content-Type") or "")
                chunks: list[bytes] = []
                total = 0
                while True:
                    block = response.read(65536)
                    if not block:
                        break
                    total += len(block)
                    if total > settings["max_bytes"]:
                        raise ValueError("page_too_large")
                    chunks.append(block)
                final = response.geturl() or current
                parsed = parse_html(b"".join(chunks), content_type, settings["text_chars"])
                parsed["url"] = final
                return parsed
        except urllib.error.HTTPError as exc:
            if exc.code in {301, 302, 303, 307, 308}:
                location = exc.headers.get("Location") or ""
                if not location:
                    raise HttpError(exc.code, "redirect_missing_location") from None
                current = urljoin(current, location)
                continue
            body = exc.read(500).decode(errors="replace")
            raise HttpError(exc.code, safe(body) or "page_http_error") from None
        except ValueError:
            raise
        except (HttpError, OSError, urllib.error.URLError) as exc:
            last_error = safe(exc) or "fetch_failed"
            raise ValueError(last_error) from None
    raise ValueError("too_many_redirects")


def _cached(conn: sqlite3.Connection, url: str) -> dict | None:
    row = conn.execute("SELECT * FROM page_cache WHERE url = ?", (url,)).fetchone()
    if not row:
        return None
    try:
        og = json.loads(row["og"] or "{}")
    except json.JSONDecodeError:
        og = {}
    if not isinstance(og, dict):
        og = {}
    return {
        "url": row["url"],
        "title": row["title"] or "",
        "description": row["description"] or "",
        "price": row["price"] or "",
        "text": row["text"] or "",
        "og": og,
    }


def _store(conn: sqlite3.Connection, url: str, page: dict) -> None:
    conn.execute(
        """
        INSERT INTO page_cache(url, title, description, price, text, og, fetched_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(url) DO UPDATE SET
          title = excluded.title,
          description = excluded.description,
          price = excluded.price,
          text = excluded.text,
          og = excluded.og,
          fetched_at = excluded.fetched_at
        """,
        (
            url,
            page.get("title") or "",
            page.get("description") or "",
            page.get("price") or "",
            page.get("text") or "",
            json.dumps(page.get("og") or {}, ensure_ascii=False),
            utcnow(),
        ),
    )


def _record_error(conn: sqlite3.Connection, raw_id: int, url: str, error: str) -> None:
    conn.execute(
        "INSERT INTO page_fetches(raw_post_id, url, error, fetched_at) VALUES (?, ?, ?, ?)",
        (raw_id, url, error[:300], utcnow()),
    )


def _block(page: dict) -> str:
    og = page.get("og") or {}
    og_lines = "\n".join(f"{key}: {value}" for key, value in og.items())
    parts = [
        f"Link: {page.get('url') or ''}",
        f"Title: {page.get('title') or ''}",
        f"Description: {page.get('description') or ''}",
        f"Price: {page.get('price') or ''}",
    ]
    if og_lines:
        parts.append("og:\n" + og_lines)
    text = page.get("text") or ""
    if text:
        parts.append("Page text:\n" + text)
    return "\n".join(parts)


def context_for(conn: sqlite3.Connection, raw_id: int, text: str, entities: object) -> tuple[str, bool]:
    urls = extract_urls(text, entities)
    if not urls:
        return "", False
    blocks: list[str] = []
    for url in urls:
        cached = _cached(conn, url)
        if cached:
            log("page_cache", raw_id=raw_id, url=url)
            blocks.append(_block(cached))
            continue
        try:
            page = fetch_page(url)
            _store(conn, url, page)
            log(
                "page_fetched",
                raw_id=raw_id,
                url=url,
                title=(page.get("title") or "")[:80],
                bytes=len(page.get("text") or ""),
            )
            blocks.append(_block(page))
        except Exception as exc:
            detail = safe(exc) or "page_fetch_failed"
            _record_error(conn, raw_id, url, detail)
            log("page_fetch_failed", raw_id=raw_id, url=url, detail=detail)
            blocks.append(
                f"Link: {url}\nPage fetch failed. Use only the raw text. Do not invent a price or specs."
            )
    return "\n\n".join(blocks), True
