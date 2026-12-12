// Parses an Instagram browser session and classifies login / checkpoint walls.
// No Playwright and no network here, so the connect form and the publisher
// share one parser and the unit tests don't launch a browser.

export const INSTAGRAM_APP_ID = '936619743392459';

export const INSTAGRAM_SESSION_EXPIRED =
  'This Instagram session has expired or was logged out. Export a fresh browser session and reconnect this channel.';

export const INSTAGRAM_CHECKPOINT =
  'Instagram is asking for a security checkpoint. Open Instagram in the browser you use for this account, finish the check, export a fresh session, and reconnect this channel.';

export const INSTAGRAM_TWO_FACTOR =
  'Instagram is asking for a login code (2FA). Finish signing in in your browser, export a fresh session, and reconnect this channel.';

export const INSTAGRAM_RATE_LIMITED =
  'Instagram is rate limiting this server right now. Wait about 5 minutes, then connect again with the same session. Do not keep retrying — each attempt makes the cooldown longer.';

export const instagramRateLimited = (status: number, body: string, url = '') => {
  if (status === 429) {
    return INSTAGRAM_RATE_LIMITED;
  }
  const haystack = `${url}\n${body}`.toLowerCase();
  if (
    haystack.includes('wait a few minutes') ||
    haystack.includes('try again later') ||
    haystack.includes('please wait a few')
  ) {
    return INSTAGRAM_RATE_LIMITED;
  }
  return undefined;
};
const REQUIRED_COOKIES = ['sessionid', 'csrftoken', 'ds_user_id'] as const;

export type InstagramSameSite = 'Strict' | 'Lax' | 'None';

export type InstagramCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: InstagramSameSite;
};

export type InstagramSession = {
  sessionid: string;
  csrftoken: string;
  ds_user_id: string;
  cookies: InstagramCookie[];
};

export type InstagramSessionResult =
  | { session: InstagramSession }
  | { error: string };

export const instagramBrowserUserAgent = () =>
  process.env.INSTAGRAM_BROWSER_USER_AGENT?.trim() ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const instagramBrowserHeadless = () =>
  process.env.INSTAGRAM_BROWSER_HEADLESS !== 'false';

// Default on (AI-generated posts). Per-post settings.aiLabel=false turns it off.
export const instagramAiLabelEnabled = (settings?: { aiLabel?: boolean }) => {
  if (settings?.aiLabel === false) {
    return false;
  }
  return process.env.INSTAGRAM_AI_LABEL !== 'false';
};

const isInstagramHost = (domain: string) => {
  const host = domain.replace(/^\./, '').toLowerCase();
  return host === 'instagram.com' || host.endsWith('.instagram.com');
};

const sameSiteOf = (value: unknown): InstagramSameSite => {
  const text = String(value || '').toLowerCase();
  if (text === 'strict') {
    return 'Strict';
  }
  if (text === 'none' || text === 'no_restriction') {
    return 'None';
  }
  return 'Lax';
};

const expiresOf = (source: Record<string, unknown>) => {
  const raw = source.expires ?? source.expirationDate;
  const parsed = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return -1;
  }
  // Chrome exports milliseconds; Playwright wants seconds.
  return parsed > 10_000_000_000 ? Math.floor(parsed / 1000) : Math.floor(parsed);
};

const cookieFromExport = (source: Record<string, unknown>): InstagramCookie | undefined => {
  const name = String(source.name || source.Name || '').trim();
  const value = String(source.value || source.Value || '');
  if (!name || !value) {
    return undefined;
  }
  const rawDomain = String(source.domain || source.Domain || '.instagram.com');
  if (!isInstagramHost(rawDomain)) {
    return undefined;
  }
  const domain =
    rawDomain === 'instagram.com' ? '.instagram.com' : rawDomain;
  const sameSite = sameSiteOf(source.sameSite);
  return {
    name,
    value,
    domain,
    path: String(source.path || source.Path || '/'),
    expires: expiresOf(source),
    httpOnly: source.httpOnly === true || source.httponly === true,
    // Playwright rejects SameSite=None without Secure.
    secure: sameSite === 'None' ? true : source.secure !== false,
    sameSite,
  };
};

const synthesized = (
  name: string,
  value: string,
  httpOnly: boolean
): InstagramCookie => ({
  name,
  value,
  domain: '.instagram.com',
  path: '/',
  expires: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 90,
  httpOnly,
  secure: true,
  sameSite: 'Lax',
});

const stripFences = (value: string) =>
  value
    .replace(/^\uFEFF/, '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();

const cookieMapFromHeader = (value: string) => {
  const map = new Map<string, string>();
  for (const part of value.split(/[;\n]/)) {
    const eq = part.indexOf('=');
    if (eq === -1) {
      continue;
    }
    const name = part.slice(0, eq).trim();
    const cookieValue = part.slice(eq + 1).trim();
    if (name && cookieValue) {
      map.set(name, cookieValue);
    }
  }
  return map;
};

const collect = (value: unknown, rich: InstagramCookie[], plain: Map<string, string>) => {
  if (!value) {
    return;
  }
  if (typeof value === 'string') {
    const text = stripFences(value);
    if (!text) {
      return;
    }
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        collect(JSON.parse(text), rich, plain);
        return;
      } catch (err) {
        // Fall through and treat it as a cookie header.
      }
    }
    for (const [name, cookieValue] of cookieMapFromHeader(text)) {
      plain.set(name, cookieValue);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collect(entry, rich, plain);
    }
    return;
  }
  if (typeof value !== 'object') {
    return;
  }
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.cookies)) {
    collect(record.cookies, rich, plain);
  }
  if (typeof record.session === 'string') {
    collect(record.session, rich, plain);
  }
  const exported = cookieFromExport(record);
  if (exported) {
    rich.push(exported);
    plain.set(exported.name, exported.value);
    return;
  }
  for (const name of REQUIRED_COOKIES) {
    const field = record[name];
    if (typeof field === 'string' && field) {
      plain.set(name, field);
    } else if (name === 'ds_user_id' && typeof field === 'number' && field > 0) {
      plain.set(name, String(field));
    }
  }
};

export const parseInstagramSession = (raw: string): InstagramSessionResult => {
  const text = stripFences(String(raw || ''));
  if (text.length < 20) {
    return {
      error:
        'Paste the Instagram session. It needs sessionid, csrftoken and ds_user_id from a browser you are logged in with.',
    };
  }
  if (text.length > 200_000) {
    return {
      error:
        'That session is too large. Paste only the Instagram cookies (sessionid, csrftoken and ds_user_id), not a full browser profile.',
    };
  }

  const rich: InstagramCookie[] = [];
  const plain = new Map<string, string>();
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      collect(JSON.parse(text), rich, plain);
    } catch (err) {
      return {
        error:
          'That session is not valid JSON. Paste a Cookie-Editor export, Playwright storage state, or {"sessionid":"...","csrftoken":"...","ds_user_id":"..."}.',
      };
    }
  } else {
    collect(text, rich, plain);
  }

  const missing = REQUIRED_COOKIES.filter((name) => !plain.get(name));
  if (missing.length) {
    return {
      error: `The Instagram session is missing ${missing.join(
        ', '
      )}. Copy those cookies from a browser where you are logged in to Instagram.`,
    };
  }

  const dsUserId = plain.get('ds_user_id') || '';
  if (!/^\d{2,}$/.test(dsUserId)) {
    return {
      error:
        'ds_user_id should be the numeric id from the ds_user_id cookie, not the username.',
    };
  }
  if ((plain.get('sessionid') || '').length < 10) {
    return { error: 'sessionid from that paste is too short to be an Instagram session.' };
  }
  if ((plain.get('csrftoken') || '').length < 8) {
    return { error: 'csrftoken from that paste is too short to be an Instagram session.' };
  }

  const byName = new Map<string, InstagramCookie>();
  for (const cookie of rich) {
    if (plain.get(cookie.name) === cookie.value) {
      byName.set(cookie.name, cookie);
    }
  }
  for (const name of REQUIRED_COOKIES) {
    if (!byName.has(name)) {
      byName.set(
        name,
        synthesized(name, plain.get(name) || '', name === 'sessionid')
      );
    }
  }
  // The headless composer looks for English buttons. This cookie only
  // applies to the browser we launch, not the person's own browser.
  byName.set('ig_lang', synthesized('ig_lang', 'en', false));

  return {
    session: {
      sessionid: plain.get('sessionid') || '',
      csrftoken: plain.get('csrftoken') || '',
      ds_user_id: dsUserId,
      cookies: [...byName.values()],
    },
  };
};

export const instagramCookieHeader = (session: InstagramSession) =>
  session.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');

export const instagramWall = (url: string, text: string) => {
  const haystack = `${url}\n${text}`.toLowerCase();
  if (
    haystack.includes('/challenge') ||
    haystack.includes('/checkpoint') ||
    haystack.includes('checkpoint_required') ||
    haystack.includes('challenge_required') ||
    haystack.includes("confirm it's you") ||
    haystack.includes('confirm it’s you') ||
    haystack.includes('suspicious login') ||
    haystack.includes('help us confirm')
  ) {
    return INSTAGRAM_CHECKPOINT;
  }
  if (
    haystack.includes('two_factor') ||
    haystack.includes('two-factor') ||
    haystack.includes('two factor') ||
    haystack.includes('enter the 6-digit') ||
    haystack.includes('authentication code') ||
    haystack.includes('login code')
  ) {
    return INSTAGRAM_TWO_FACTOR;
  }
  if (
    haystack.includes('/accounts/login') ||
    haystack.includes('login_required') ||
    haystack.includes('login required')
  ) {
    return INSTAGRAM_SESSION_EXPIRED;
  }
  return undefined;
};

export const instagramApiFailure = (message: string) =>
  instagramRateLimited(0, message) || instagramWall('', message);

export const instagramRelease = (
  body: any,
  requestUrl: string
): { postId: string; releaseURL: string } | undefined => {
  const media = body?.media || body?.payload?.media;
  const code = media?.code;
  if (!code || typeof code !== 'string') {
    return undefined;
  }
  const reel =
    requestUrl.includes('configure_to_clips') ||
    media?.product_type === 'clips' ||
    media?.product_type === 'igtv';
  return {
    postId: String(media.id || media.pk || code),
    releaseURL: `https://www.instagram.com/${reel ? 'reel' : 'p'}/${code}/`,
  };
};
