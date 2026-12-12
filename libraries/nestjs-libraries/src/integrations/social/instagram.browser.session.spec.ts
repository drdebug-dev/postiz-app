import {
  INSTAGRAM_CHECKPOINT,
  INSTAGRAM_RATE_LIMITED,
  INSTAGRAM_SESSION_EXPIRED,
  INSTAGRAM_TWO_FACTOR,
  instagramAiLabelEnabled,
  instagramApiFailure,
  instagramRateLimited,
  instagramRelease,
  instagramWall,
  parseInstagramSession,
} from './instagram.browser.session';

const sessionid = '1234567890%3Aabcdefghijklmnop';
const csrftoken = 'csrf-token-value';
const dsUserId = '17841400000000000';

describe('parseInstagramSession', () => {
  it('reads a sessionid, csrftoken and ds_user_id object', () => {
    const parsed = parseInstagramSession(
      JSON.stringify({
        sessionid,
        csrftoken,
        ds_user_id: dsUserId,
      })
    );
    expect('session' in parsed).toBe(true);
    if (!('session' in parsed)) {
      return;
    }
    expect(parsed.session.sessionid).toBe(sessionid);
    expect(parsed.session.csrftoken).toBe(csrftoken);
    expect(parsed.session.ds_user_id).toBe(dsUserId);
    expect(parsed.session.cookies.find((cookie) => cookie.name === 'ig_lang')?.value).toBe(
      'en'
    );
    expect(
      parsed.session.cookies.find((cookie) => cookie.name === 'sessionid')?.httpOnly
    ).toBe(true);
  });

  it('reads a cookie header and a Cookie-Editor export', () => {
    const header = parseInstagramSession(
      `sessionid=${sessionid}; csrftoken=${csrftoken}; ds_user_id=${dsUserId}`
    );
    expect('session' in header).toBe(true);

    const fenced = parseInstagramSession(
      '```json\n' +
        JSON.stringify([
          {
            name: 'sessionid',
            value: sessionid,
            domain: '.instagram.com',
            path: '/',
            secure: true,
            httpOnly: true,
            sameSite: 'no_restriction',
            expirationDate: 1_800_000_000,
          },
          {
            name: 'csrftoken',
            value: csrftoken,
            domain: '.instagram.com',
          },
          {
            name: 'ds_user_id',
            value: dsUserId,
            domain: '.instagram.com',
          },
          {
            name: 'SID',
            value: 'not-instagram',
            domain: '.google.com',
          },
        ]) +
        '\n```'
    );
    expect('session' in fenced).toBe(true);
    if (!('session' in fenced)) {
      return;
    }
    expect(fenced.session.cookies.some((cookie) => cookie.domain.includes('google'))).toBe(
      false
    );
    expect(
      fenced.session.cookies.find((cookie) => cookie.name === 'sessionid')?.sameSite
    ).toBe('None');
  });

  it('reads Playwright storage state', () => {
    const parsed = parseInstagramSession(
      JSON.stringify({
        cookies: [
          {
            name: 'sessionid',
            value: sessionid,
            domain: '.instagram.com',
            path: '/',
            expires: 1_800_000_000,
            httpOnly: true,
            secure: true,
            sameSite: 'Lax',
          },
          {
            name: 'csrftoken',
            value: csrftoken,
            domain: '.instagram.com',
            path: '/',
            expires: 1_800_000_000,
            httpOnly: false,
            secure: true,
            sameSite: 'Lax',
          },
          {
            name: 'ds_user_id',
            value: dsUserId,
            domain: '.instagram.com',
            path: '/',
            expires: -1,
            httpOnly: false,
            secure: true,
            sameSite: 'Lax',
          },
        ],
        origins: [],
      })
    );
    expect('session' in parsed).toBe(true);
  });

  it('rejects a paste that cannot log in', () => {
    expect(parseInstagramSession('')).toEqual({
      error: expect.stringContaining('sessionid'),
    });
    expect(parseInstagramSession('{' + 'not-json'.repeat(5))).toEqual({
      error: expect.stringContaining('not valid JSON'),
    });
    const missing = parseInstagramSession(
      JSON.stringify({ sessionid, csrftoken })
    );
    expect('error' in missing && missing.error).toEqual(
      expect.stringContaining('ds_user_id')
    );
    const username = parseInstagramSession(
      JSON.stringify({
        sessionid,
        csrftoken,
        ds_user_id: 'not-a-number',
      })
    );
    expect('error' in username && username.error).toEqual(
      expect.stringContaining('numeric')
    );
  });
});

describe('instagramAiLabelEnabled', () => {
  const original = process.env.INSTAGRAM_AI_LABEL;

  afterEach(() => {
    if (original === undefined) {
      delete process.env.INSTAGRAM_AI_LABEL;
    } else {
      process.env.INSTAGRAM_AI_LABEL = original;
    }
  });

  it('defaults to true when the env var is unset', () => {
    delete process.env.INSTAGRAM_AI_LABEL;
    expect(instagramAiLabelEnabled()).toBe(true);
  });

  it('disables when INSTAGRAM_AI_LABEL is false', () => {
    process.env.INSTAGRAM_AI_LABEL = 'false';
    expect(instagramAiLabelEnabled()).toBe(false);
  });

  it('disables when settings.aiLabel is false even if env defaults on', () => {
    delete process.env.INSTAGRAM_AI_LABEL;
    expect(instagramAiLabelEnabled({ aiLabel: false })).toBe(false);
  });
});

describe('instagram walls and permalinks', () => {
  it('names a login wall, a checkpoint and a 2FA prompt', () => {
    expect(instagramWall('https://www.instagram.com/', 'Home')).toBeUndefined();
    expect(instagramWall('https://www.instagram.com/accounts/login/', '')).toBe(
      INSTAGRAM_SESSION_EXPIRED
    );
    expect(instagramWall('https://www.instagram.com/challenge/123/', '')).toBe(
      INSTAGRAM_CHECKPOINT
    );
    expect(instagramWall('', 'two_factor_required')).toBe(INSTAGRAM_TWO_FACTOR);
    expect(
      instagramRateLimited(
        401,
        '{"message":"Please wait a few minutes before you try again.","require_login":true}'
      )
    ).toBe(INSTAGRAM_RATE_LIMITED);
    expect(instagramRateLimited(429, '')).toBe(INSTAGRAM_RATE_LIMITED);
    expect(instagramRateLimited(200, '{"status":"ok"}')).toBeUndefined();
    expect(
      instagramApiFailure('Please wait a few minutes before you try again.')
    ).toBe(INSTAGRAM_RATE_LIMITED);
  });

  it('builds the feed and reel permalinks from the configure response', () => {
    expect(
      instagramRelease(
        { media: { code: 'ABC123', pk: '99', product_type: 'feed' } },
        'https://www.instagram.com/api/v1/media/configure/'
      )
    ).toEqual({
      postId: '99',
      releaseURL: 'https://www.instagram.com/p/ABC123/',
    });
    expect(
      instagramRelease(
        { media: { code: 'REEL1', id: '55', product_type: 'clips' } },
        'https://www.instagram.com/api/v1/media/configure_to_clips/'
      )
    ).toEqual({
      postId: '55',
      releaseURL: 'https://www.instagram.com/reel/REEL1/',
    });
    expect(instagramRelease({ status: 'ok' }, 'https://www.instagram.com/')).toBeUndefined();
  });
});
