# Content pipeline

A small sidecar that reads a private Telegram channel, writes one version per platform, and saves **drafts** in Postiz. It does not publish.

It talks only to Telegram (the reader bot), an OpenAI-compatible chat API, and the Postiz public API. Copy this folder to a server and run `docker compose up -d` once Postiz is already on the Docker network named below.

The publishing bot (`TELEGRAM_TOKEN`, `contentmanagersssbot`) is not used here. This service uses `READER_BOT_TOKEN` (`readerssssssbot`).

## Setup next to this repo

From the repo root:

```bash
docker compose -f docker-compose.local.yaml --env-file .env.local up -d --build telegram-bot-api content-pipeline
```

Naming the two services starts them without recreating Postiz. UI stays at http://localhost:4007.

Logs:

```bash
docker compose -f docker-compose.local.yaml --env-file .env.local logs -f content-pipeline
```

Fill the variables in `.env.local`, then run the same `up` command again so the container picks them up. `docker restart` does not reload compose environment.

| Variable | Purpose |
| --- | --- |
| `READER_BOT_TOKEN` | Token of `readerssssssbot`. The bot must stay an admin of the raw channel. |
| `RAW_CHANNEL_ID` | `-1005748381743` (channel "wpland kham"). |
| `LLM_BASE_URL` | API root that serves `/chat/completions`, for example `https://api.openai.com/v1`. |
| `LLM_API_KEY` | Key for that API. |
| `LLM_MODEL` | Model name sent in the chat request. |
| `POSTIZ_API_URL` | `http://postiz:5000/api` on the compose network. From the host that is `http://localhost:4007/api`. |
| `POSTIZ_API_KEY` | Organization API key. See below. |
| `PUBLIC_MEDIA_BASE_URL` | Optional. Public `https` origin that serves Postiz uploads, no path. Empty by default. When a video cover was uploaded to a localhost or non-public host, the publisher rewrites that URL's origin to this value and attaches it. When this is empty, the cover stays off the draft and a one-time hint is logged. |
| `PLATFORMS` | `telegram,instagram,x,linkedin` |
| `TELEGRAM_API_ID` | `api_id` from https://my.telegram.org. Not the bot token. Required by `telegram-bot-api`. |
| `TELEGRAM_API_HASH` | `api_hash` from the same page. |
| `TELEGRAM_API_BASE` | Bot API root. Compose defaults to `http://telegram-bot-api:8081`. If this variable is unset, the collector uses `https://api.telegram.org`. |

`telegram-bot-api` is the [aiogram image](https://github.com/aiogram/telegram-bot-api) of the official `tdlib/telegram-bot-api`. `TELEGRAM_LOCAL=1` turns on `--local`, which lifts the 20 MB `getFile` limit. It has no published ports. Its data volume is mounted read-only into `content-pipeline` at `/var/lib/telegram-bot-api`. In `--local` mode `getFile` returns an absolute path; the collector copies that file into `/media` and logs the size. A relative `file_path` is still downloaded over HTTP.

The collector keeps using the cloud API until `migrate-local-api` finishes. After that it polls `TELEGRAM_API_BASE`.

If the LLM settings or the Postiz key are empty, or no matching integration exists, the row stays queued and the process keeps running.

### Where to copy the Postiz API key

In the Postiz UI open **Settings** (`/settings`) → **Agents / Dev** → **API Key** → **Reveal**, then Copy.

That tab is shown for an admin (not the USER role) when the organization tier includes the public API. Paste the value into `POSTIZ_API_KEY`. The service sends it as the `Authorization` header, which is what the public API expects.

### Commands

```bash
docker compose -f docker-compose.local.yaml --env-file .env.local exec content-pipeline status
docker compose -f docker-compose.local.yaml --env-file .env.local exec content-pipeline retry 12
docker compose -f docker-compose.local.yaml --env-file .env.local exec content-pipeline regenerate 12
docker compose -f docker-compose.local.yaml --env-file .env.local exec content-pipeline import /inbox
docker compose -f docker-compose.local.yaml --env-file .env.local exec content-pipeline migrate-local-api
docker compose -f docker-compose.local.yaml --env-file .env.local exec content-pipeline delete 12
docker compose -f docker-compose.local.yaml --env-file .env.local exec content-pipeline covers
docker compose -f docker-compose.local.yaml --env-file .env.local exec content-pipeline retry-cover 12
```

`status` prints counts per state. `retry <id>` clears the error and runs that raw post again. `regenerate <id>` calls the model again and creates new drafts. Old drafts already in Postiz are left as they are. Use `regenerate <id>` for variants that were written before copy switched to English.

`covers` lists drafted variants whose video cover was not attached because the upload URL has no public host. `retry-cover <raw_id>` deletes those Postiz drafts (`DELETE /public/v1/posts/{id}`) and creates them again as drafts once `PUBLIC_MEDIA_BASE_URL` can rewrite the URL. It never publishes.

`migrate-local-api` runs once. It drains pending cloud updates with the stored offset, calls `logOut` on `https://api.telegram.org`, then polls the local server. Running it again logs `already_done` and does not call `logOut` a second time. After `logOut` the bot cannot use the cloud Bot API for 10 minutes. Do not run it until `telegram-bot-api` is up: the cloud session is closed even if the local server is down.

`delete <raw_id>` removes that raw post, its variants, its page-fetch errors, and its files under `/media`. It does not delete anything already saved in Postiz. Cached product pages are shared by URL and are left in place.

`import <path>` reads a Telegram Desktop export (`result.json` plus its media folders). Put the export in `content-pipeline/inbox` on the host (mounted at `/inbox`). Messages that share `grouped_id` become one raw post. Each other message is its own post. Import uses the same generator and publisher.

### States

Raw posts move `waiting_text` → `collected` → `generated` → `drafted`.

- `waiting_text` — media is stored, but there is no caption, no link, and no attached text. Nothing is generated and no draft is created. `status` prints the count and each post's message ids.
- `collected` — text is stored, generation not finished (missing LLM config or a failed call).
- `generated` — copy is ready, draft not created yet (missing API key, no integration, or Postiz rejected the draft).
- `drafted` — a draft exists in Postiz for every platform.
- `needs_regenerate` — text was edited or added after variants already existed. Old variants and Postiz drafts stay. Run `regenerate <id>` when the new text should be used. `retry` does not do this.

Variants use the same idea, plus `queued` while they wait for a key or a matching integration. Nothing is published. Draft dates are the next free slot.

### Prompts and slots

Edit these files on the host. The container reads them on the next loop. No rebuild.

- `config/prompts.yaml` — language (`en`), brand `wpland`, and per platform: tone, max length, hashtag rule, instructions. The model must return JSON `{text, hashtags, notes}`. Title, caption, and hashtags are English even when the raw text is Persian. Hashtags are English (`#WordPress`, `#WordPressSecurity`, `#WooCommerce`) and Instagram always includes `#wpland`. Hashtags are appended to the post. `notes` stay in SQLite and are not posted. If the model returns Persian or Arabic letters, generation fails with `non_english_output` and retries with backoff.
- `config/pipeline.yaml` — timezone `Asia/Tehran`, slots such as `10:00` and `18:00`, which Postiz provider identifiers match each platform, and the settings Postiz requires (`who_can_reply_post` for X, `post_type` for Instagram). Set `integration_ids.<platform>` to a specific integration id to override the automatic match.

Default identifier order for Instagram is `instagram-browser`, then `instagram`, then `instagram-standalone`. The first connected, non-disabled account wins. This local Postiz image includes the browser provider.

Lengths used in the default prompts: Telegram 4096, Instagram 2200, X 280, LinkedIn 3000.

Photos and videos are copied to the media volume. File size is logged. There is no 20 MB skip. Postiz drafts can attach `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, and `.mp4`. Other files stay on disk and are not attached.

### Caption, cover, and product links

Every raw post has media: one Telegram message with a file, or one album (`media_group_id`). A text-only message is never a post.

Text-only messages are extra text, in this order:

1. If it replies to a message that belongs to a media post, it attaches to that post. Reply to the media (or to text already attached to it) when you want a specific post.
2. Otherwise it attaches to the newest media post still `waiting_text`.
3. Otherwise it attaches to the newest media post from the last `attach_window_minutes` (default 10) in `config/pipeline.yaml`.
4. If nothing matches, it is kept as an orphan and attaches to the next media post that arrives inside that window.

While an album is still being collected, a text message waits for that album instead of sticking to an older post. Every attach decision is logged (`reply`, `waiting_text`, `window`, `hold_for_album`, `orphan`).

A media post with no caption, no URL, and no attached text stays `waiting_text`. Text can arrive as a later text-only message, as a reply, or by editing the caption in Telegram (`edited_channel_post` updates the stored caption). The combined text is the media caption plus attached texts, in order. URLs in any of those parts are fetched as product pages.

If that text changes after variants or drafts exist, the post is marked `needs_regenerate` and nothing new is created until `regenerate <id>`.

If an album has exactly one video and one or more photos, the video is `main`, the first photo is `cover`, and later photos are `gallery`. Otherwise the first video (or the first photo, if there is no video) is `main` and the rest are `gallery`.

`config/pipeline.yaml` `media` says what each platform receives. The cover is never a separate attachment.

- Instagram (`instagram` and `instagram-standalone`): one video is a Reel. `post_type` stays `post` (the settings DTO has no Reel value; a single video uses `media_type=REELS`). The cover is `image.thumbnail`, which those providers send as `cover_url`. Photos only stay a post; several photos are a carousel.
- `instagram-browser` has no settings DTO and no cover field. One video file is published as a Reel. Sending the cover as a second file would make a carousel, so it is left out. Postiz accepts `image.thumbnail` only when the upload URL has a public host (`@IsUrl` with `require_tld`). A `localhost` upload path is rewritten to `PUBLIC_MEDIA_BASE_URL` when that origin is set, and the path is kept. When it is not set, the thumbnail is left off (`cover_not_attached`, `thumbnail_url_not_accepted`) and a one-time hint asks for `PUBLIC_MEDIA_BASE_URL`. The post is still one video. The same rewrite applies to a YouTube `settings.thumbnail` path.
- YouTube, when `youtube` is added to `PLATFORMS` and connected: the cover is `settings.thumbnail`. The draft title is the first line of the caption, cut to 100 characters. Other platforms receive the video only.
- A caption URL is fetched (timeout, size cap, redirects, the User-Agent in `page_fetch`). Title, description, `og:*`, price, and the main text are cached in SQLite per URL and passed to the model with the caption. A failed fetch is stored on that raw post and generation continues with the caption only. Prompts tell the model to write about the product in English, to include the link where the platform allows it, to say "Link in bio." on Instagram instead of putting the URL in the caption, and not to invent a price or specs.

Albums (`media_group_id`) are merged into one raw post after a short wait (`album_wait_seconds` in `pipeline.yaml`). The Telegram update offset is stored in SQLite so a restart does not drop or repeat posts.

### Data

Compose keeps SQLite in the `content-pipeline-data` volume (`/data/pipeline.sqlite`) and downloads in `content-pipeline-media` (`/media`).

### Move this folder to a server

1. Copy `content-pipeline/` to the server (include `config/`, the Dockerfile, and `.env.example`).
2. `cp .env.example .env` and fill the tokens. `POSTIZ_API_URL` must reach Postiz from this container. On the same compose network that is `http://postiz:5000/api`.
3. Postiz from `docker-compose.local.yaml` creates a network named `postiz-local_postiz-network`. `docker-compose.yaml` in this folder joins that network as external. If your Postiz project name differs, change the `name:` under `networks.postiz`.
4. Fill `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`. `docker compose up -d` starts `telegram-bot-api` and `content-pipeline`. The Bot API port is not published. Then run `docker compose exec content-pipeline migrate-local-api` once.

Do not run this compose and the repo compose at the same time: both use the container name `content-pipeline`.

Backups of the repo compose file and `.env.local` are `docker-compose.local.yaml.bak` (and later numbered copies) and `.env.local.bak*`. Do not commit an env backup.

---

# خط لوله محتوا

یک سرویس کوچک کنار Postiz که کانال خصوصی تلگرام را می‌خواند، برای هر پلتفرم یک نسخه می‌سازد، و در Postiz فقط **پیش‌نویس** ذخیره می‌کند. چیزی را خودش منتشر نمی‌کند.

فقط با تلگرام (بات خواننده)، یک API سازگار با OpenAI، و API عمومی Postiz حرف می‌زند. این پوشه را روی سرور کپی کنید و، وقتی Postiz روی شبکه داکرِ پایین باشد، `docker compose up -d` کافی است.

بات انتشار (`TELEGRAM_TOKEN` و `contentmanagersssbot`) اینجا استفاده نمی‌شود. این سرویس با `READER_BOT_TOKEN` (`readerssssssbot`) کار می‌کند.

## راه‌اندازی کنار همین مخزن

از ریشه مخزن:

```bash
docker compose -f docker-compose.local.yaml --env-file .env.local up -d --build telegram-bot-api content-pipeline
```

با نام بردن این دو سرویس، Postiz دوباره ساخته نمی‌شود. رابط همان http://localhost:4007 می‌ماند.

لاگ:

```bash
docker compose -f docker-compose.local.yaml --env-file .env.local logs -f content-pipeline
```

متغیرها را در `.env.local` پر کنید و همان دستور `up` را دوباره بزنید. `docker restart` محیط compose را دوباره نمی‌خواند.

| متغیر | کار |
| --- | --- |
| `READER_BOT_TOKEN` | توکن `readerssssssbot`. بات باید ادمین کانال خام بماند. |
| `RAW_CHANNEL_ID` | `-1005748381743` (کانال «wpland kham»). |
| `LLM_BASE_URL` | ریشه API که `/chat/completions` دارد، مثلاً `https://api.openai.com/v1`. |
| `LLM_API_KEY` | کلید همان API. |
| `LLM_MODEL` | نام مدل در درخواست چت. |
| `POSTIZ_API_URL` | روی شبکه compose برابر `http://postiz:5000/api`. از خود سیستم: `http://localhost:4007/api`. |
| `POSTIZ_API_KEY` | کلید API سازمان. پایین را ببینید. |
| `PUBLIC_MEDIA_BASE_URL` | اختیاری. مبدأ `https` عمومی که فایل‌های آپلود Postiz را سرو می‌کند، بدون مسیر. پیش‌فرض خالی است. اگر کاور ویدیو روی localhost یا میزبان غیرعمومی آپلود شده باشد، مبدأ همان URL با این مقدار عوض می‌شود و کاور وصل می‌شود. اگر خالی باشد، کاور به پیش‌نویس وصل نمی‌شود و یک‌بار راهنما لاگ می‌شود. |
| `PLATFORMS` | `telegram,instagram,x,linkedin` |
| `TELEGRAM_API_ID` | `api_id` از https://my.telegram.org. این توکن بات نیست. برای `telegram-bot-api` لازم است. |
| `TELEGRAM_API_HASH` | `api_hash` از همان صفحه. |
| `TELEGRAM_API_BASE` | ریشه Bot API. compose به‌طور پیش‌فرض `http://telegram-bot-api:8081` می‌گذارد. اگر این متغیر خالی باشد، جمع‌کننده از `https://api.telegram.org` استفاده می‌کند. |

`telegram-bot-api` ایمیج [aiogram](https://github.com/aiogram/telegram-bot-api) از `tdlib/telegram-bot-api` رسمی است. `TELEGRAM_LOCAL=1` یعنی `--local`، و محدودیت ۲۰ مگابایت `getFile` برداشته می‌شود. پورتی روی میزبان منتشر نمی‌شود. والیوم داده‌اش فقط‌خواندنی داخل `content-pipeline` در `/var/lib/telegram-bot-api` سوار می‌شود. در حالت `--local`، `getFile` یک مسیر مطلق برمی‌گرداند. جمع‌کننده همان فایل را در `/media` کپی می‌کند و اندازه را لاگ می‌کند. اگر `file_path` نسبی باشد، دانلود HTTP می‌ماند.

تا وقتی `migrate-local-api` تمام نشده، جمع‌کننده همان API ابری را می‌خواند. بعد از آن `TELEGRAM_API_BASE` را poll می‌کند.

اگر تنظیم مدل یا کلید Postiz خالی باشد، یا یکپارچه‌سازیِ مطابق پیدا نشود، ردیف در صف می‌ماند و پروسه خاموش نمی‌شود.

### کلید API را از کجا بردارید

در Postiz بروید به **Settings** (مسیر `/settings`) → **Agents / Dev** → **API Key** → **Reveal** و بعد Copy.

این زبانه برای ادمین (نه نقش USER) و وقتی پلن سازمان API عمومی دارد نشان داده می‌شود. مقدار را در `POSTIZ_API_KEY` بگذارید. سرویس آن را در هدر `Authorization` می‌فرستد، همان‌طور که API عمومی انتظار دارد.

### دستورها

```bash
docker compose -f docker-compose.local.yaml --env-file .env.local exec content-pipeline status
docker compose -f docker-compose.local.yaml --env-file .env.local exec content-pipeline retry 12
docker compose -f docker-compose.local.yaml --env-file .env.local exec content-pipeline regenerate 12
docker compose -f docker-compose.local.yaml --env-file .env.local exec content-pipeline import /inbox
docker compose -f docker-compose.local.yaml --env-file .env.local exec content-pipeline migrate-local-api
docker compose -f docker-compose.local.yaml --env-file .env.local exec content-pipeline delete 12
docker compose -f docker-compose.local.yaml --env-file .env.local exec content-pipeline covers
docker compose -f docker-compose.local.yaml --env-file .env.local exec content-pipeline retry-cover 12
```

`status` تعداد هر وضعیت را نشان می‌دهد. `retry <id>` خطا را پاک می‌کند و همان پست خام را دوباره اجرا می‌کند. `regenerate <id>` دوباره از مدل متن می‌گیرد و پیش‌نویس تازه می‌سازد. پیش‌نویس‌های قبلی در Postiz می‌مانند. برای نسخه‌هایی که قبل از انگلیسی شدن متن ساخته شده‌اند `regenerate <id>` را بزنید.

`covers` پیش‌نویس‌هایی را فهرست می‌کند که کاور ویدیویشان به‌خاطر URL بدون میزبان عمومی وصل نشده. `retry-cover <raw_id>` آن پیش‌نویس‌ها را در Postiz حذف می‌کند (`DELETE /public/v1/posts/{id}`) و دوباره به‌صورت پیش‌نویس می‌سازد، به شرطی که `PUBLIC_MEDIA_BASE_URL` بتواند URL را بازنویسی کند. چیزی منتشر نمی‌شود.

`migrate-local-api` یک‌بار اجرا می‌شود. به‌روزرسانی‌های معلق ابر را با offset ذخیره‌شده خالی می‌کند، یک‌بار `logOut` را روی `https://api.telegram.org` می‌زند، بعد سرور محلی را poll می‌کند. اجرای دوباره `already_done` لاگ می‌کند و `logOut` را دوباره صدا نمی‌زند. بعد از `logOut` بات تا ۱۰ دقیقه نمی‌تواند به API ابری برگردد. تا وقتی `telegram-bot-api` بالا نیست این دستور را نزنید: نشست ابری بسته می‌شود حتی اگر سرور محلی خاموش باشد.

`delete <raw_id>` همان پست خام، نسخه‌ها، خطای گرفتن صفحه، و فایل‌های `/media` را پاک می‌کند. چیزی را که قبلاً در Postiz ذخیره شده پاک نمی‌کند. کش صفحه محصول بر اساس URL مشترک است و می‌ماند.

`import <path>` خروجی Telegram Desktop را می‌خواند (`result.json` به‌همراه پوشه رسانه‌ها). خروجی را در `content-pipeline/inbox` روی میزبان بگذارید (داخل کانتینر `/inbox`). پیام‌هایی که `grouped_id` مشترک دارند یک پست خام می‌شوند. بقیه هر کدام یک پست. ایمپورت از همان مولد و ناشر استفاده می‌کند.

### وضعیت‌ها

پست خام این مسیر را می‌رود: `waiting_text` → `collected` → `generated` → `drafted`.

- `waiting_text` — رسانه ذخیره شده، ولی کپشن، لینک، و متن پیوست هیچ‌کدام نیست. تولید نمی‌شود و پیش‌نویس ساخته نمی‌شود. `status` تعداد را نشان می‌دهد و شناسه پیام هر پست را فهرست می‌کند.
- `collected` — متن ذخیره شده و تولید هنوز تمام نشده (تنظیم مدل خالی است یا درخواست شکست خورده).
- `generated` — متن آماده است و پیش‌نویس هنوز ساخته نشده (کلید API نیست، یکپارچه‌سازی نیست، یا Postiz پیش‌نویس را رد کرده).
- `drafted` — برای هر پلتفرم یک پیش‌نویس در Postiz هست.
- `needs_regenerate` — بعد از ساخته شدن نسخه‌ها، متن ویرایش یا اضافه شده. نسخه‌ها و پیش‌نویس‌های Postiz می‌مانند. برای متن تازه `regenerate <id>` را بزنید. `retry` این کار را نمی‌کند.

نسخه‌ها هم همین‌طورند، به‌اضافه `queued` وقتی منتظر کلید یا یکپارچه‌سازیِ مطابق‌اند. چیزی منتشر نمی‌شود. تاریخ پیش‌نویس، بعدی‌ترین زمان آزاد است.

### پرامپت و زمان‌بندی

این فایل‌ها را روی میزبان ویرایش کنید. کانتینر در حلقه بعد آن‌ها را می‌خواند. نیازی به build دوباره نیست.

- `config/prompts.yaml` — زبان (`en`)، برند `wpland`، و برای هر پلتفرم: لحن، سقف کاراکتر، قانون هشتگ، توضیح. مدل باید JSON با کلیدهای `text` و `hashtags` و `notes` برگرداند. عنوان، کپشن و هشتگ انگلیسی‌اند، حتی اگر متن خام فارسی باشد. هشتگ‌ها انگلیسی‌اند (`#WordPress`، `#WordPressSecurity`، `#WooCommerce`) و اینستاگرام همیشه `#wpland` دارد. هشتگ‌ها به متن پست اضافه می‌شوند. `notes` فقط در SQLite می‌ماند. اگر مدل حروف فارسی یا عربی برگرداند، تولید با `non_english_output` شکست می‌خورد و با backoff دوباره تلاش می‌شود.
- `config/pipeline.yaml` — منطقه زمانی `Asia/Tehran`، زمان‌هایی مثل `10:00` و `18:00`، شناسه ارائه‌دهنده Postiz برای هر پلتفرم، و تنظیماتی که Postiz لازم دارد (`who_can_reply_post` برای X و `post_type` برای اینستاگرام). برای انتخاب دستی، `integration_ids.<platform>` را برابر id یکپارچه‌سازی بگذارید.

ترتیب پیش‌فرض اینستاگرام: `instagram-browser`، بعد `instagram`، بعد `instagram-standalone`. اولین حساب وصل و غیرفعال‌نشده برداشته می‌شود. ایمیج محلی Postiz ارائه‌دهنده مرورگر را دارد.

سقف پیش‌فرض: تلگرام ۴۰۹۶، اینستاگرام ۲۲۰۰، X برابر ۲۸۰، لینکدین ۳۰۰۰.

عکس و ویدیو در والیوم رسانه کپی می‌شود. اندازه فایل لاگ می‌شود. رد کردن ۲۰ مگابایت دیگر نیست. پیش‌نویس Postiz این پسوندها را می‌پذیرد: `.png` `.jpg` `.jpeg` `.gif` `.webp` `.mp4`. بقیه روی دیسک می‌مانند و به پیش‌نویس وصل نمی‌شوند.

### کپشن، کاور، و لینک محصول

هر پست خام رسانه دارد: یک پیام تلگرام با فایل، یا یک آلبوم (`media_group_id`). پیامِ فقط‌متنی هیچ‌وقت خودش یک پست نیست.

پیام فقط‌متنی، متن اضافه است، به این ترتیب:

1. اگر پاسخ (reply) به پیامی باشد که مال یک پست رسانه است، به همان پست می‌چسبد. برای انتخاب یک پست مشخص، به خود رسانه یا به متنی که قبلاً به آن چسبیده پاسخ دهید.
2. وگرنه به تازه‌ترین پست رسانه‌ای که هنوز `waiting_text` است می‌چسبد.
3. وگرنه به تازه‌ترین پست رسانه در `attach_window_minutes` دقیقه اخیر (پیش‌فرض ۱۰، در `config/pipeline.yaml`) می‌چسبد.
4. اگر هیچ‌کدام نباشد، به‌صورت یتیم می‌ماند و به پست رسانه بعدی که در همان پنجره برسد می‌چسبد.

تا وقتی آلبوم هنوز جمع نشده، متن منتظر همان آلبوم می‌ماند و به پست قدیمی‌تر نمی‌چسبد. هر تصمیم چسباندن لاگ می‌شود (`reply`، `waiting_text`، `window`، `hold_for_album`، `orphan`).

پست رسانه بدون کپشن، بدون URL، و بدون متن پیوست در `waiting_text` می‌ماند. متن می‌تواند با یک پیام فقط‌متنی بعدی، با پاسخ، یا با ویرایش کپشن در تلگرام برسد (`edited_channel_post` کپشن ذخیره‌شده را عوض می‌کند). متن نهایی، کپشن رسانه به‌علاوه متن‌های پیوست به ترتیب است. URL در هر کدام از این‌ها برای صفحه محصول گرفته می‌شود.

اگر این متن بعد از وجود نسخه یا پیش‌نویس عوض شود، پست `needs_regenerate` می‌شود و تا `regenerate <id>` چیز تازه‌ای ساخته نمی‌شود.

اگر آلبوم دقیقاً یک ویدیو و یک یا چند عکس داشته باشد، ویدیو `main` است، اولین عکس `cover`، و عکس‌های بعدی `gallery`. در غیر این صورت اولین ویدیو (یا اگر ویدیو نیست، اولین عکس) `main` است و بقیه `gallery`.

بخش `media` در `config/pipeline.yaml` می‌گوید هر پلتفرم چه چیزی می‌گیرد. کاور هیچ‌وقت به‌تنهایی پیوست نمی‌شود.

- اینستاگرام (`instagram` و `instagram-standalone`): یک ویدیو Reel است. `post_type` همان `post` می‌ماند (DTO مقدار Reel ندارد؛ یک ویدیو با `media_type=REELS` می‌رود). کاور در `image.thumbnail` است و این ارائه‌دهنده‌ها آن را `cover_url` می‌فرستند. فقط عکس، پست می‌ماند؛ چند عکس کاروسل است.
- `instagram-browser` تنظیمات و فیلد کاور ندارد. یک فایل ویدیو به‌صورت Reel منتشر می‌شود. فرستادن کاور به‌عنوان فایل دوم کاروسل می‌سازد، پس کنار گذاشته می‌شود. Postiz مقدار `image.thumbnail` را فقط وقتی می‌پذیرد که آدرس آپلود میزبان عمومی داشته باشد (`@IsUrl` با `require_tld`). مسیر `localhost` اگر `PUBLIC_MEDIA_BASE_URL` تنظیم شده باشد به همان مبدأ بازنویسی می‌شود و مسیر فایل می‌ماند. اگر تنظیم نشده باشد، thumbnail وصل نمی‌شود (`cover_not_attached`، `thumbnail_url_not_accepted`) و یک‌بار راهنمای `PUBLIC_MEDIA_BASE_URL` لاگ می‌شود. پست همچنان یک ویدیو است. همین بازنویسی برای `settings.thumbnail` یوتیوب هم هست.
- یوتیوب، وقتی `youtube` به `PLATFORMS` اضافه و وصل شود: کاور `settings.thumbnail` است. عنوان پیش‌نویس، خط اول کپشن است و تا ۱۰۰ کاراکتر بریده می‌شود. بقیه پلتفرم‌ها فقط ویدیو را می‌گیرند.
- اگر کپشن URL داشته باشد، صفحه گرفته می‌شود (مهلت، سقف اندازه، ریدایرکت، و User-Agent داخل `page_fetch`). عنوان، توضیح، `og:*`، قیمت، و متن اصلی برای هر URL در SQLite کش می‌شود و همراه کپشن به مدل می‌رسد. اگر گرفتن صفحه شکست بخورد، خطا برای همان پست خام ذخیره می‌شود و تولید فقط با کپشن ادامه پیدا می‌کند. پرامپت به مدل می‌گوید درباره محصول به انگلیسی بنویسد، لینک را جایی بگذارد که پلتفرم اجازه می‌دهد، در اینستاگرام به‌جای URL در کپشن «Link in bio.» بگوید، و قیمت یا مشخصاتی را که در داده نیست نسازد.

آلبوم‌ها (`media_group_id`) بعد از یک مکث کوتاه (`album_wait_seconds` در `pipeline.yaml`) یک پست خام می‌شوند. offset به‌روزرسانی تلگرام در SQLite ذخیره می‌شود تا با ری‌استارت چیزی جا نماند و تکرار نشود.

### داده

SQLite در والیوم `content-pipeline-data` است (`/data/pipeline.sqlite`) و فایل‌ها در `content-pipeline-media` (`/media`).

### بردن همین پوشه به سرور

1. پوشه `content-pipeline/` را کپی کنید (`config/`، Dockerfile، و `.env.example` را جا نگذارید).
2. `cp .env.example .env` و توکن‌ها را پر کنید. `POSTIZ_API_URL` باید از داخل همین کانتینر به Postiz برسد. روی همان شبکه compose این آدرس است: `http://postiz:5000/api`.
3. Postizِ `docker-compose.local.yaml` شبکه‌ای به نام `postiz-local_postiz-network` می‌سازد. `docker-compose.yaml` این پوشه به آن شبکه خارجی وصل می‌شود. اگر نام پروژه Postiz فرق دارد، `name` زیر `networks.postiz` را عوض کنید.
4. `TELEGRAM_API_ID` و `TELEGRAM_API_HASH` را پر کنید. `docker compose up -d` هر دو سرویس `telegram-bot-api` و `content-pipeline` را بالا می‌آورد. پورت Bot API منتشر نمی‌شود. بعد یک‌بار `docker compose exec content-pipeline migrate-local-api` را بزنید.

این compose و compose مخزن را همزمان اجرا نکنید. هر دو کانتینر را `content-pipeline` نامیده‌اند.

نسخه پشتیبان compose و `.env.local` از نصب اول: `docker-compose.local.yaml.bak` و `.env.local.bak`. فایل پشتیبان env را commit نکنید.
