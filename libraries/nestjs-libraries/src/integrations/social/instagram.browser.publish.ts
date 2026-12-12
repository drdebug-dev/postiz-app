import { rmSync } from 'fs';
import { writeFile } from 'fs/promises';
import {
  BadBody,
  Disconnect,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { setHeartbeatDetails } from '@gitroom/nestjs-libraries/temporal/temporal.heartbeat';
import type { Browser, BrowserContext, FileChooser, Locator, Page } from 'playwright';
import {
  INSTAGRAM_APP_ID,
  INSTAGRAM_CHECKPOINT,
  INSTAGRAM_RATE_LIMITED,
  INSTAGRAM_SESSION_EXPIRED,
  INSTAGRAM_TWO_FACTOR,
  InstagramSession,
  instagramApiFailure,
  instagramBrowserHeadless,
  instagramBrowserUserAgent,
  instagramCookieHeader,
  instagramRateLimited,
  instagramRelease,
  instagramWall,
} from './instagram.browser.session';

export type InstagramBrowserAccount = {
  id: string;
  username: string;
  name: string;
  picture: string;
};
const IDENTIFIER = 'instagram-browser';

let browserChain: Promise<unknown> = Promise.resolve();

// The Instagram worker queue is shared with the official provider, so this
// process only launches one Chromium at a time.
const withBrowserLock = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = browserChain.then(fn, fn);
  browserChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
};

const reconnectError = (message: string) => {
  if (message === INSTAGRAM_CHECKPOINT || message === INSTAGRAM_TWO_FACTOR) {
    return new Disconnect(IDENTIFIER, '{}', '{}', message);
  }
  return new Disconnect(
    IDENTIFIER,
    '{}',
    '{}',
    message || INSTAGRAM_SESSION_EXPIRED
  );
};

const composerError = (message: string) =>
  new BadBody(IDENTIFIER, '{}', '{}', message);

const chromiumMissing = (err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  return /Executable doesn't exist|browserType\.launch|Failed to launch/i.test(
    message
  );
};

const dismissBanners = async (page: Page) => {
  const buttons = [
    /allow all cookies/i,
    /decline optional cookies/i,
    /only allow essential/i,
    /^not now$/i,
  ];
  for (const name of buttons) {
    const button = page.getByRole('button', { name }).first();
    if (await button.isVisible().catch(() => false)) {
      await button.click().catch(() => undefined);
    }
  }
};

const pageWall = async (page: Page) => {
  const url = page.url();
  const text = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '');
  const wall = instagramWall(url, text.slice(0, 4000));
  if (wall) {
    return wall;
  }
  const rate = instagramRateLimited(0, text.slice(0, 4000), url);
  if (rate) {
    return rate;
  }
  const loginForm = page.locator('input[name="username"]');
  if (
    (await loginForm.count().catch(() => 0)) > 0 &&
    (await loginForm.first().isVisible().catch(() => false))
  ) {
    return INSTAGRAM_SESSION_EXPIRED;
  }
  return undefined;
};

const assertLoggedIn = async (page: Page) => {
  const wall = await pageWall(page);
  if (wall === INSTAGRAM_RATE_LIMITED) {
    throw composerError(wall);
  }
  if (wall) {
    throw reconnectError(wall);
  }
};

const accountFromApiBody = (
  data: any,
  session: InstagramSession
): InstagramBrowserAccount | undefined => {
  const failure = instagramApiFailure(
    String(data?.message || data?.error_type || '')
  );
  if (failure || data?.checkpoint_url || data?.two_factor_required) {
    return undefined;
  }
  const user = data?.user || data?.form_data || {};
  const username = String(user.username || '')
    .replace(/^@/, '')
    .trim();
  if (!username || data?.status === 'fail') {
    return undefined;
  }
  const name = String(user.full_name || user.fullName || '').trim();
  return {
    id: String(user.pk_id || user.pk || session.ds_user_id),
    username,
    name: name || username,
    picture: String(
      user.profile_pic_url_hd || user.profile_pic_url || user.profile_pic || ''
    ),
  };
};

const accountFromHomePage = async (
  page: Page,
  session: InstagramSession
): Promise<InstagramBrowserAccount | undefined> => {
  const scraped = await page
    .evaluate(() => {
      const images = Array.from(
        document.querySelectorAll('img[alt*="profile picture" i]')
      ) as HTMLImageElement[];
      for (const image of images) {
        const alt = (image.getAttribute('alt') || '').trim();
        const match = alt.match(/^(.+?)(?:'s|’s) profile picture$/i);
        if (!match?.[1]) {
          continue;
        }
        return {
          username: match[1].replace(/^@/, '').trim(),
          picture: image.currentSrc || image.src || '',
        };
      }
      const profile = document.querySelector(
        'a[href^="/"][href$="/"]:not([href="/"])'
      ) as HTMLAnchorElement | null;
      const href = profile?.getAttribute('href') || '';
      const fromHref = href.match(/^\/([A-Za-z0-9._]+)\/$/);
      if (fromHref?.[1] && !['explore', 'reels', 'direct', 'accounts'].includes(fromHref[1])) {
        return { username: fromHref[1], picture: '' };
      }
      return undefined;
    })
    .catch(() => undefined);
  if (!scraped?.username) {
    return undefined;
  }
  return {
    id: session.ds_user_id,
    username: scraped.username,
    name: scraped.username,
    picture: scraped.picture || '',
  };
};

const launchInstagramContext = async (session: InstagramSession) => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({
    headless: instagramBrowserHeadless(),
    args: [
      '--disable-blink-features=AutomationControlled',
      '--disable-dev-shm-usage',
      '--no-sandbox',
      '--disable-gpu',
    ],
  });
  const context = await browser.newContext({
    userAgent: instagramBrowserUserAgent(),
    viewport: { width: 1366, height: 768 },
    locale: 'en-US',
    timezoneId: 'America/New_York',
    deviceScaleFactor: 1,
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', {
      get: () => undefined,
    });
  });
  await context.addCookies(session.cookies);
  return { browser, context };
};

const enabledButton = async (page: Page, name: RegExp, timeout: number) => {
  const found = await page
    .waitForFunction(
      (pattern) => {
        const expression = new RegExp(pattern, 'i');
        return Array.from(document.querySelectorAll('[role="button"], button')).some(
          (node) => {
            const text = (node.textContent || '').trim();
            return (
              expression.test(text) &&
              node.getAttribute('aria-disabled') !== 'true'
            );
          }
        );
      },
      name.source,
      { timeout }
    )
    .then(() => true)
    .catch(() => false);
  if (!found) {
    return undefined;
  }
  const button = page.getByRole('button', { name }).first();
  if (await button.isVisible().catch(() => false)) {
    return button;
  }
  return undefined;
};

const clickButton = async (button: Locator) => {
  await button.click({ timeout: 15000 });
};

const captionBox = (page: Page) =>
  page
    .locator(
      '[aria-label="Write a caption..."], [aria-label="Write a caption"], textarea[aria-label*="caption" i], div[role="textbox"][aria-label*="caption" i]'
    )
    .first();

const clickableAncestor = (item: Locator) =>
  item.locator(
    'xpath=ancestor-or-self::*[self::a or self::button or @role="button" or @role="link" or (@tabindex and number(@tabindex) >= 0)][1]'
  );

const REELS_HEADING = 'Video posts are now shared as reels';

export const reelsInterstitialVisible = async (page: Page) =>
  page
    .getByText(REELS_HEADING, { exact: false })
    .first()
    .isVisible()
    .catch(() => false);

const tryDismissStrategy = async (
  page: Page,
  strategy: string,
  attempt: () => Promise<void>
) => {
  try {
    await attempt();
  } catch {
    return false;
  }
  await page.waitForTimeout(700);
  if (await reelsInterstitialVisible(page)) {
    return false;
  }
  console.log(`Instagram interstitial dismissed via ${strategy}`);
  return true;
};

// Crop is often covered by "Video posts are now shared as reels" with a full-width
// blue OK. The modal can nest inside the Crop dialog, so do not filter it out.
export const dismissInterstitials = async (page: Page): Promise<boolean> => {
  if (!(await reelsInterstitialVisible(page))) {
    return false;
  }

  if (
    await tryDismissStrategy(page, 'role-button-ok', async () => {
      await page
        .getByRole('button', { name: 'OK', exact: true })
        .last()
        .click({ force: true, timeout: 3000 });
    })
  ) {
    return true;
  }

  if (
    await tryDismissStrategy(page, 'text-ok-ancestor', async () => {
      const ok = page.getByText('OK', { exact: true }).last();
      const clickable = clickableAncestor(ok);
      if ((await clickable.count().catch(() => 0)) > 0) {
        await clickable.first().click({ force: true, timeout: 3000 });
        return;
      }
      await ok.click({ force: true, timeout: 3000 });
    })
  ) {
    return true;
  }

  if (
    await tryDismissStrategy(page, 'css-has-text-ok', async () => {
      await page
        .locator('button:has-text("OK"), div[role="button"]:has-text("OK")')
        .last()
        .click({ force: true, timeout: 3000 });
    })
  ) {
    return true;
  }

  if (
    await tryDismissStrategy(page, 'mouse-click-ok', async () => {
      const box = await page.getByText('OK', { exact: true }).last().boundingBox();
      if (!box) {
        throw new Error('ok_bbox_missing');
      }
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    })
  ) {
    return true;
  }

  if (
    await tryDismissStrategy(page, 'keyboard-enter', async () => {
      await page.keyboard.press('Enter');
    })
  ) {
    return true;
  }

  return false;
};

// The reels notice often appears a few seconds after the video starts processing.
export const waitForReelsInterstitial = async (page: Page) => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await reelsInterstitialVisible(page)) {
      if (await dismissInterstitials(page)) {
        return true;
      }
    }
    await page.waitForTimeout(500);
  }
  if (await reelsInterstitialVisible(page)) {
    return dismissInterstitials(page);
  }
  return false;
};

type ComposerFileInput = {
  setInputFiles: (files: string[]) => Promise<void>;
};

const redactSecrets = (value: string) =>
  value
    .replace(/sessionid=[^;\s&]+/gi, 'sessionid=[redacted]')
    .replace(/csrftoken=[^;\s&]+/gi, 'csrftoken=[redacted]');

// A composer failure leaves the page on screen. The screenshot and URL stay
// in the container so the missing file input can be checked without cookies.
export const saveComposerDebug = async (page: Page) => {
  const stamp = Date.now();
  const png = `/tmp/instagram-debug-${stamp}.png`;
  const txt = `/tmp/instagram-debug-${stamp}.txt`;
  const html = `/tmp/instagram-debug-${stamp}.html`;
  try {
    await page.screenshot({ path: png, fullPage: true, timeout: 8000 });
    await writeFile(txt, redactSecrets(page.url()), 'utf8');
    const dialogs = page.locator('[role="dialog"]');
    const total = await dialogs.count().catch(() => 0);
    const parts: string[] = [];
    for (let index = 0; index < total; index++) {
      const raw = await dialogs
        .nth(index)
        .evaluate((node) => (node as HTMLElement).outerHTML)
        .catch(() => '');
      parts.push(redactSecrets(String(raw || '').slice(0, 20_000)));
    }
    await writeFile(html, parts.join('\n\n<!-- dialog -->\n\n'), 'utf8');
    console.log(`Instagram composer debug html=${html}`);
    return `${png} ${html}`;
  } catch {
    return undefined;
  }
};

const createTrigger = (page: Page) =>
  page
    .getByRole('link', { name: /^(?:new post|create)$/i })
    .or(page.getByRole('button', { name: /^(?:new post|create)$/i }))
    .or(page.locator('[aria-label="New post" i], [aria-label="Create" i]'))
    .first();

// Instagram's Create control expands an inline sidebar list (Post / Live video /
// Ad). That list is not role=menu, and the Post row's accessible name often
// includes the trailing icon ("Post Post"), so /^post$/ never matches.
export const postMenuItem = (page: Page) => {
  const byRole = page
    .getByRole('link', { name: /^post\b/i })
    .or(page.getByRole('button', { name: /^post\b/i }))
    .or(page.getByRole('menuitem', { name: /^post\b/i }));
  const byNavText = page
    .locator('nav, [role="navigation"], aside')
    .getByText('Post', { exact: true });
  const byCreateHref = page.locator(
    'a[href*="/create/"], [aria-label^="Post" i]'
  );
  const byLiveNeighbor = page
    .locator('div')
    .filter({ has: page.getByText(/live video/i) })
    .getByText('Post', { exact: true });
  return byRole
    .or(byNavText)
    .or(byCreateHref)
    .or(byLiveNeighbor)
    .and(page.locator(':visible'))
    .first();
};

const clickPostMenuItem = async (item: Locator) => {
  const clickable = item.locator(
    'xpath=ancestor-or-self::*[self::a or @role="link" or @role="button" or @role="menuitem" or (@tabindex and number(@tabindex) >= 0)][1]'
  );
  if ((await clickable.count().catch(() => 0)) > 0) {
    await clickable.first().click({ timeout: 5000 });
    return;
  }
  await item.click({ timeout: 5000 });
};

const fileInput = (page: Page) => page.locator('input[type="file"]').first();

const MENU_WAIT_MS = 8000;

const firstComposerStep = (input: Locator, menuItem: Locator) =>
  new Promise<'file' | 'menu' | undefined>((resolve) => {
    let left = 2;
    let settled = false;
    const done = (value: 'file' | 'menu' | undefined) => {
      if (settled) {
        return;
      }
      if (value) {
        settled = true;
        resolve(value);
        return;
      }
      left -= 1;
      if (left === 0) {
        settled = true;
        resolve(undefined);
      }
    };
    input
      .waitFor({ state: 'attached', timeout: MENU_WAIT_MS })
      .then(() => done('file'))
      .catch(() => done(undefined));
    menuItem
      .waitFor({ state: 'visible', timeout: MENU_WAIT_MS })
      .then(() => done('menu'))
      .catch(() => done(undefined));
  });

const fileChooserInput = (chooser: FileChooser): ComposerFileInput => ({
  setInputFiles: (files: string[]) => chooser.setFiles(files),
});

export const openComposer = async (page: Page): Promise<ComposerFileInput> => {
  setHeartbeatDetails('instagram-browser: open composer');
  const trigger = createTrigger(page);
  await trigger.click({ timeout: 20000 });
  const input = fileInput(page);
  const menuItem = postMenuItem(page);
  const opened = await firstComposerStep(input, menuItem);
  if (opened === 'menu') {
    const attached = await input
      .waitFor({ state: 'attached', timeout: 200 })
      .then(() => true)
      .catch(() => false);
    if (!attached) {
      await clickPostMenuItem(menuItem);
    }
  }
  try {
    await input.waitFor({ state: 'attached', timeout: 20000 });
    return input;
  } catch (err) {
    const select = page
      .getByRole('button', { name: /select from computer/i })
      .first();
    if (await select.isVisible().catch(() => false)) {
      const chooserPromise = page
        .waitForEvent('filechooser', { timeout: 20000 })
        .catch(() => undefined);
      try {
        await select.click();
        const chooser = await chooserPromise;
        if (chooser) {
          return fileChooserInput(chooser);
        }
      } catch {
        chooserPromise.catch(() => undefined);
      }
    }
    throw err;
  }
};

const mediaOrientation = async (
  page: Page
): Promise<'portrait' | 'landscape' | 'unknown'> => {
  const size = await page
    .evaluate(() => {
      const root =
        document.querySelector('[role="dialog"]') || document.body;
      const video = root.querySelector('video') as HTMLVideoElement | null;
      if (video && (video.videoWidth || video.videoHeight)) {
        return { width: video.videoWidth, height: video.videoHeight };
      }
      const img = root.querySelector('img') as HTMLImageElement | null;
      if (img && (img.naturalWidth || img.naturalHeight)) {
        return { width: img.naturalWidth, height: img.naturalHeight };
      }
      return undefined;
    })
    .catch(() => undefined);
  if (!size?.width || !size?.height) {
    return 'unknown';
  }
  if (size.height > size.width) {
    return 'portrait';
  }
  if (size.width > size.height) {
    return 'landscape';
  }
  return 'unknown';
};

const cropToggle = async (page: Page) => {
  const byRole = page.getByRole('button', { name: /select crop/i }).first();
  if (await byRole.isVisible().catch(() => false)) {
    return byRole;
  }
  const labeled = page
    .locator(
      'button:has(svg[aria-label="Select crop" i]), button:has(svg[aria-label="Select Crop" i]), [role="button"]:has(svg[aria-label="Select crop" i]), [role="button"]:has(svg[aria-label="Select Crop" i])'
    )
    .first();
  if (await labeled.isVisible().catch(() => false)) {
    return labeled;
  }
  const anyCrop = page
    .locator('button:has(svg[aria-label*="crop" i]), [role="button"]:has(svg[aria-label*="crop" i])')
    .first();
  if (await anyCrop.isVisible().catch(() => false)) {
    return anyCrop;
  }
  return undefined;
};

const cropOption = async (page: Page, label: string) => {
  const pattern = new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
  for (const role of ['button', 'menuitem'] as const) {
    const item = page.getByRole(role, { name: pattern }).first();
    if (await item.isVisible().catch(() => false)) {
      return item;
    }
  }
  const text = page.getByText(label, { exact: true }).first();
  if (await text.isVisible().catch(() => false)) {
    const clickable = clickableAncestor(text);
    if ((await clickable.count().catch(() => 0)) > 0) {
      return clickable.first();
    }
    return text;
  }
  return undefined;
};

// Instagram defaults Crop to 1:1; pick Original (or a sensible aspect) before Next.
export const selectCropAspect = async (page: Page) => {
  const toggle = await cropToggle(page);
  if (!toggle) {
    console.log('Instagram crop toggle not found; continuing');
    return undefined;
  }
  await toggle.click({ timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(400);

  let chosen = 'Original';
  let option = await cropOption(page, 'Original');
  if (!option) {
    const orientation = await mediaOrientation(page);
    const fallbacks =
      orientation === 'portrait'
        ? ['9:16', '4:5']
        : orientation === 'landscape'
          ? ['16:9']
          : ['4:5'];
    for (const label of fallbacks) {
      option = await cropOption(page, label);
      if (option) {
        chosen = label;
        break;
      }
    }
  }
  if (!option) {
    console.log('Instagram crop menu opened but no ratio option found; continuing');
    return undefined;
  }
  await option.click({ timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(400);
  console.log(`Instagram crop set to ${chosen}`);
  return chosen;
};

const coverSectionLabel = (page: Page) =>
  page
    .getByText(/cover photo|^cover$/i)
    .or(page.getByRole('heading', { name: /cover photo|^cover$/i }))
    .first();

export const coverSectionVisible = async (page: Page) =>
  coverSectionLabel(page)
    .isVisible()
    .catch(() => false);

// Nearest block around the Cover label so we do not hit the Create media input
// (that control often accepts image/* as well as video).
const coverSectionRoot = (page: Page) =>
  coverSectionLabel(page).locator(
    'xpath=ancestor::*[self::section or @role="group" or @role="dialog" or self::div][1]'
  );

const coverImageInput = (page: Page) =>
  coverSectionRoot(page)
    .locator('input[type="file"][accept*="image"]')
    .first();

const coverSelectFromComputer = (page: Page) =>
  coverSectionRoot(page)
    .getByRole('button', { name: /select from computer/i })
    .or(page.getByRole('button', { name: /select from computer/i }))
    .or(coverSectionRoot(page).getByText(/select from computer/i))
    .or(page.getByText(/select from computer/i))
    .first();

const coverPreviewSignature = async (page: Page) =>
  page
    .evaluate(() => {
      const dialog =
        document.querySelector('[role="dialog"]') || document.body;
      const images = Array.from(dialog.querySelectorAll('img')).map(
        (img) =>
          `${(img as HTMLImageElement).currentSrc || img.src || ''}|${
            (img as HTMLImageElement).naturalWidth
          }x${(img as HTMLImageElement).naturalHeight}`
      );
      return images.join(';');
    })
    .catch(() => '');

const waitForCoverPreview = async (page: Page, before: string) => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const after = await coverPreviewSignature(page);
    if (after && after !== before) {
      return true;
    }
    await page.waitForTimeout(400);
  }
  return false;
};

// Best-effort custom cover on the Edit step. Never throws; missing UI skips.
export const uploadVideoCover = async (page: Page, coverPath: string) => {
  if (!coverPath) {
    console.log('Instagram cover skipped: no cover');
    return false;
  }
  if (!(await coverSectionVisible(page))) {
    console.log('Instagram cover skipped: cover section not found');
    return false;
  }

  const before = await coverPreviewSignature(page);
  try {
    const input = coverImageInput(page);
    const inputReady = await input
      .waitFor({ state: 'attached', timeout: 2000 })
      .then(() => true)
      .catch(() => false);
    if (inputReady) {
      await input.setInputFiles(coverPath);
    } else {
      const select = coverSelectFromComputer(page);
      if (!(await select.isVisible().catch(() => false))) {
        console.log('Instagram cover skipped: no file input');
        await saveComposerDebug(page);
        return false;
      }
      const chooserPromise = page
        .waitForEvent('filechooser', { timeout: 10000 })
        .catch(() => undefined);
      await select.click({ timeout: 5000 });
      const chooser = await chooserPromise;
      if (!chooser) {
        console.log('Instagram cover skipped: file chooser missing');
        await saveComposerDebug(page);
        return false;
      }
      await chooser.setFiles(coverPath);
    }

    const updated = await waitForCoverPreview(page, before);
    if (!updated) {
      console.log('Instagram cover skipped: preview did not update');
      await saveComposerDebug(page);
      return false;
    }
    console.log('Instagram cover uploaded');
    return true;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.log(
      `Instagram cover skipped: ${reason
        .replace(/sessionid=[^;\s]+/gi, 'sessionid=[redacted]')
        .slice(0, 200)}`
    );
    await saveComposerDebug(page);
    return false;
  }
};

export const advanceToCaption = async (
  page: Page,
  video: boolean,
  coverPath?: string
) => {
  setHeartbeatDetails('instagram-browser: composer steps');
  const stepTimeout = video ? 120_000 : 45_000;
  let cropTried = false;
  let coverTried = false;
  for (let step = 0; step < 6; ) {
    if (await dismissInterstitials(page)) {
      // Interstitials are not composer steps; keep the same budget.
      continue;
    }
    const caption = captionBox(page);
    if (await caption.isVisible().catch(() => false)) {
      if (video && coverPath && !coverTried) {
        console.log('Instagram cover skipped: cover section not found');
      }
      return caption;
    }
    if (!cropTried) {
      cropTried = true;
      await selectCropAspect(page);
    }
    if (video && !coverTried && cropTried && (await coverSectionVisible(page))) {
      coverTried = true;
      if (coverPath) {
        await uploadVideoCover(page, coverPath);
      } else {
        console.log('Instagram cover skipped: no cover');
      }
    }
    const next = await enabledButton(page, /^next$/i, stepTimeout);
    if (!next) {
      break;
    }
    await clickButton(next);
    // The next screen renders another Next button; let this click land first.
    await page.waitForTimeout(600);
    step += 1;
  }
  const caption = captionBox(page);
  if (await caption.isVisible().catch(() => false)) {
    if (video && coverPath && !coverTried) {
      console.log('Instagram cover skipped: cover section not found');
    }
    return caption;
  }
  throw composerError(
    'Instagram opened, but the create-post steps did not reach the caption. If Instagram is showing a login or security check, reconnect this channel with a fresh session. Otherwise try a JPG, PNG, or MP4.'
  );
};

const readConfigure = async (page: Page, video: boolean) => {
  const timeout = video ? 8 * 60 * 1000 : 3 * 60 * 1000;
  return page
    .waitForResponse(
      (response) => {
        if (response.request().method() !== 'POST') {
          return false;
        }
        return /\/media\/configure/.test(response.url());
      },
      { timeout }
    )
    .catch(() => undefined);
};

export const sharingDialogVisible = async (page: Page) => {
  const byLabel = page.locator('[role="dialog"][aria-label="Sharing"]').first();
  if (await byLabel.isVisible().catch(() => false)) {
    return true;
  }
  const heading = page.getByRole('heading', { name: /^Sharing$/i }).first();
  if (await heading.isVisible().catch(() => false)) {
    return true;
  }
  const text = page.getByText(/^Sharing$/i).first();
  return text.isVisible().catch(() => false);
};

export const shareFailedDialogVisible = async (page: Page) => {
  const byLabel = page
    .locator('[role="dialog"][aria-label="Post couldn\'t be shared"]')
    .first();
  if (await byLabel.isVisible().catch(() => false)) {
    return true;
  }
  const text = page.getByText(/Post couldn't be shared/i).first();
  return text.isVisible().catch(() => false);
};

export const shareSuccessVisible = async (page: Page) =>
  page
    .getByText(/Post shared|Your post has been shared|Reel shared/i)
    .first()
    .isVisible()
    .catch(() => false);

const elapsedSeconds = (started: number) =>
  Math.max(0, Math.round((Date.now() - started) / 1000));

// Stay on the page while Instagram shows the Sharing spinner; closing early aborts video upload.
export const waitForShareOutcome = async (page: Page, video: boolean) => {
  const minutes = video ? 10 : 2;
  const timeoutMs = minutes * 60 * 1000;
  const started = Date.now();
  console.log(`Instagram share clicked elapsed=${elapsedSeconds(started)}s`);
  setHeartbeatDetails('instagram-browser: share');

  let sawSharing = false;
  while (Date.now() - started < timeoutMs) {
    if (await shareFailedDialogVisible(page)) {
      console.log(
        `Instagram sharing failed elapsed=${elapsedSeconds(started)}s`
      );
      throw composerError("Post couldn't be shared");
    }
    if (await shareSuccessVisible(page)) {
      console.log(
        `Instagram sharing finished elapsed=${elapsedSeconds(started)}s`
      );
      return 'success' as const;
    }
    const sharing = await sharingDialogVisible(page);
    if (sharing) {
      if (!sawSharing) {
        sawSharing = true;
        console.log(
          `Instagram sharing visible elapsed=${elapsedSeconds(started)}s`
        );
        setHeartbeatDetails('instagram-browser: sharing');
      }
    } else if (sawSharing) {
      console.log(
        `Instagram sharing finished elapsed=${elapsedSeconds(started)}s`
      );
      return 'success' as const;
    }
    await page.waitForTimeout(2000);
  }

  if (await shareFailedDialogVisible(page)) {
    console.log(`Instagram sharing failed elapsed=${elapsedSeconds(started)}s`);
    throw composerError("Post couldn't be shared");
  }
  if (await shareSuccessVisible(page)) {
    console.log(
      `Instagram sharing finished elapsed=${elapsedSeconds(started)}s`
    );
    return 'success' as const;
  }
  if (sawSharing && (await sharingDialogVisible(page))) {
    console.log(
      `Instagram sharing timed out elapsed=${elapsedSeconds(started)}s`
    );
    await saveComposerDebug(page);
    throw composerError(
      `Instagram was still sharing after ${minutes} minutes`
    );
  }
  if (sawSharing) {
    console.log(
      `Instagram sharing finished elapsed=${elapsedSeconds(started)}s`
    );
    return 'success' as const;
  }
  console.log(
    `Instagram sharing timed out elapsed=${elapsedSeconds(started)}s`
  );
  await saveComposerDebug(page);
  throw composerError(`Instagram was still sharing after ${minutes} minutes`);
};

export const releaseFromProfile = async (page: Page, username: string) => {
  if (!username) {
    return {
      postId: 'shared',
      releaseURL: 'https://www.instagram.com/',
    };
  }
  setHeartbeatDetails('instagram-browser: read new post');
  await page
    .goto(`https://www.instagram.com/${encodeURIComponent(username)}/`, {
      waitUntil: 'domcontentloaded',
      timeout: 45000,
    })
    .catch(() => undefined);
  const href = await page
    .locator('a[href*="/p/"], a[href*="/reel/"]')
    .first()
    .getAttribute('href')
    .catch(() => null);
  if (!href) {
    return {
      postId: 'shared',
      releaseURL: `https://www.instagram.com/${username}/`,
    };
  }
  const path = href.startsWith('http') ? href : `https://www.instagram.com${href}`;
  const code = path.split('/').filter(Boolean).pop() || 'shared';
  return { postId: code, releaseURL: path.split('?')[0] };
};

const configureRelease = async (
  pending: Promise<Awaited<ReturnType<typeof readConfigure>>>
) => {
  const response = await pending;
  if (!response) {
    return undefined;
  }
  const body = await response.json().catch(() => ({}));
  const failure =
    instagramApiFailure(String(body?.message || body?.error_type || '')) ||
    (body?.status === 'fail'
      ? instagramWall(response.url(), JSON.stringify(body).slice(0, 2000))
      : undefined);
  if (failure === INSTAGRAM_RATE_LIMITED) {
    throw composerError(failure);
  }
  if (failure) {
    throw reconnectError(failure);
  }
  if (body?.status === 'fail' || body?.spam) {
    throw composerError(
      'Instagram blocked this post. Open Instagram and clear any warning on the account before trying again.'
    );
  }
  return instagramRelease(body, response.url());
};

const advancedSettingsControl = (page: Page) =>
  page
    .getByRole('button', { name: /advanced settings/i })
    .or(page.getByText(/advanced settings/i))
    .first();

const aiLabelText = (page: Page) =>
  page.getByText(/AI label|Add AI label|Label as AI|AI info/i).first();

const aiLabelRow = (label: Locator) =>
  label.locator(
    'xpath=ancestor::*[self::label or self::div or self::section or @role="group" or @role="listitem"][1]'
  );

const aiLabelToggleNear = (label: Locator) => {
  const row = aiLabelRow(label);
  return row
    .locator('input[type="checkbox"]')
    .or(row.locator('[role="switch"]'))
    .first();
};

const toggleIsOn = async (toggle: Locator) => {
  const aria = await toggle.getAttribute('aria-checked').catch(() => null);
  if (aria === 'true') {
    return true;
  }
  if (aria === 'false') {
    return false;
  }
  return toggle.isChecked().catch(() => false);
};

const confirmAiLabelDialog = async (page: Page) => {
  const confirm = page
    .getByRole('button', { name: /^(OK|Continue|Got it)$/i })
    .or(page.getByText(/^(OK|Continue|Got it)$/i))
    .first();
  if (await confirm.isVisible().catch(() => false)) {
    await confirm.click({ timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(400);
  }
};

// Best-effort "AI info" label on the caption step. Never throws.
export const enableInstagramAiLabel = async (page: Page) => {
  try {
    const advanced = advancedSettingsControl(page);
    if (!(await advanced.isVisible().catch(() => false))) {
      console.log('Instagram AI label not found');
      await saveComposerDebug(page);
      return false;
    }
    await advanced.click({ timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(500);

    const label = aiLabelText(page);
    if (!(await label.isVisible().catch(() => false))) {
      console.log('Instagram AI label not found');
      await saveComposerDebug(page);
      await advanced.click({ timeout: 3000 }).catch(() => undefined);
      return false;
    }

    const toggle = aiLabelToggleNear(label);
    const toggleReady = await toggle
      .waitFor({ state: 'attached', timeout: 3000 })
      .then(() => true)
      .catch(() => false);
    if (!toggleReady) {
      console.log('Instagram AI label not found');
      await saveComposerDebug(page);
      await advanced.click({ timeout: 3000 }).catch(() => undefined);
      return false;
    }

    if (await toggleIsOn(toggle)) {
      console.log('Instagram AI label on');
      await advanced.click({ timeout: 3000 }).catch(() => undefined);
      return true;
    }

    await toggle.click({ timeout: 5000 });
    await confirmAiLabelDialog(page);
    await page.waitForTimeout(400);

    if (await toggleIsOn(toggle)) {
      console.log('Instagram AI label on');
      await advanced.click({ timeout: 3000 }).catch(() => undefined);
      return true;
    }

    console.log('Instagram AI label not found');
    await saveComposerDebug(page);
    await advanced.click({ timeout: 3000 }).catch(() => undefined);
    return false;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.log(
      `Instagram AI label not found: ${reason
        .replace(/sessionid=[^;\s]+/gi, 'sessionid=[redacted]')
        .slice(0, 200)}`
    );
    await saveComposerDebug(page);
    return false;
  }
};

const publishInPage = async (
  page: Page,
  files: string[],
  caption: string,
  video: boolean,
  username: string,
  coverPath?: string,
  aiLabel?: boolean
) => {
  await dismissBanners(page);
  await assertLoggedIn(page);
  const input = await openComposer(page);
  setHeartbeatDetails('instagram-browser: upload media');
  await input.setInputFiles(files);
  await waitForReelsInterstitial(page);
  const box = await advanceToCaption(page, video, coverPath);
  if (caption.trim()) {
    setHeartbeatDetails('instagram-browser: caption');
    await box.click({ timeout: 15000 });
    try {
      await box.fill(caption);
    } catch {
      await page.keyboard.insertText(caption);
    }
  }
  if (aiLabel) {
    setHeartbeatDetails('instagram-browser: AI label');
    await enableInstagramAiLabel(page);
  }
  const share =
    (await enabledButton(page, /^share$/i, video ? 120_000 : 45_000)) ||
    (await enabledButton(page, /^share\b/i, 5000));
  if (!share) {
    throw composerError(
      'Instagram did not enable Share. Check the account before trying again so you do not publish twice, then reconnect the channel if Instagram is asking you to log in.'
    );
  }
  setHeartbeatDetails('instagram-browser: share');
  const pending = readConfigure(page, video);
  let apiRelease: { postId: string; releaseURL: string } | undefined;
  let apiError: unknown;
  const pendingRelease = configureRelease(pending).then(
    (release) => {
      apiRelease = release;
    },
    (err) => {
      apiError = err;
    }
  );
  await clickButton(share);
  // Wait on the Sharing dialog so Chromium is not closed mid-upload.
  await waitForShareOutcome(page, video);
  await Promise.race([pendingRelease, page.waitForTimeout(1000)]);
  if (apiError) {
    throw apiError;
  }
  if (apiRelease) {
    return apiRelease;
  }
  await assertLoggedIn(page);
  return releaseFromProfile(page, username);
};

const sessionFailure = (status: number, raw: string, url: string) => {
  const limited = instagramRateLimited(status, raw, url);
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    data = undefined;
  }
  if (data && typeof data === 'object') {
    const named = instagramApiFailure(
      String(data?.message || data?.error_type || '')
    );
    if (named) {
      return named;
    }
    if (data?.checkpoint_url) {
      return INSTAGRAM_CHECKPOINT;
    }
    if (data?.two_factor_required) {
      return INSTAGRAM_TWO_FACTOR;
    }
  }
  if (limited) {
    return limited;
  }
  if (status >= 300 && status < 400) {
    return instagramWall(url, raw.slice(0, 2000)) || INSTAGRAM_SESSION_EXPIRED;
  }
  if (!raw || raw.trim().startsWith('<')) {
    return instagramWall(url, raw.slice(0, 2000)) || INSTAGRAM_SESSION_EXPIRED;
  }
  return (
    instagramWall(url, raw.slice(0, 2000)) ||
    'Instagram did not accept this session. Paste sessionid, csrftoken and ds_user_id from a browser where you are logged in.'
  );
};

// Instagram often answers the private account API with "please wait a few
// minutes" from a datacenter IP even when the session cookies are valid.
// The logged-in homepage is the fallback that still proves the session.
export const verifyInstagramBrowserSession = (session: InstagramSession) =>
  withBrowserLock(async (): Promise<InstagramBrowserAccount | string> => {
    let browser: Browser | undefined;
    let context: BrowserContext | undefined;
    try {
      const launched = await launchInstagramContext(session);
      browser = launched.browser;
      context = launched.context;
      let apiFailure: string | undefined;
      try {
        const response = await context.request.get(
          'https://www.instagram.com/api/v1/accounts/current_user/?edit=true',
          {
            headers: {
              Cookie: instagramCookieHeader(session),
              'X-CSRFToken': session.csrftoken,
              'X-IG-App-ID': INSTAGRAM_APP_ID,
              'X-Requested-With': 'XMLHttpRequest',
              Referer: 'https://www.instagram.com/',
              Accept: '*/*',
            },
            maxRedirects: 0,
            timeout: 20_000,
          }
        );
        const raw = await response.text();
        let data: any;
        try {
          data = JSON.parse(raw);
        } catch (err) {
          data = undefined;
        }
        const account =
          data && typeof data === 'object'
            ? accountFromApiBody(data, session)
            : undefined;
        if (account) {
          return account;
        }
        apiFailure = sessionFailure(response.status(), raw, response.url());
        if (
          apiFailure === INSTAGRAM_CHECKPOINT ||
          apiFailure === INSTAGRAM_TWO_FACTOR
        ) {
          return apiFailure;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(
          `Instagram account API missed, checking the homepage: ${message
            .replace(/sessionid=[^;\s]+/gi, 'sessionid=[redacted]')
            .slice(0, 200)}`
        );
      }

      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      page.setDefaultNavigationTimeout(30_000);
      await page.goto('https://www.instagram.com/', {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      });
      await dismissBanners(page);
      await page
        .locator('[aria-label="New post"], input[name="username"]')
        .first()
        .waitFor({ timeout: 12_000 })
        .catch(() => undefined);

      const wall = await pageWall(page);
      if (wall === INSTAGRAM_CHECKPOINT || wall === INSTAGRAM_TWO_FACTOR) {
        return wall;
      }
      const fromPage = await accountFromHomePage(page, session);
      if (fromPage && wall !== INSTAGRAM_SESSION_EXPIRED) {
        return fromPage;
      }
      // A datacenter IP often gets "please wait" or a login redirect while
      // the same cookies still work in a normal browser. Don't call that
      // an expired session.
      if (
        apiFailure === INSTAGRAM_RATE_LIMITED ||
        wall === INSTAGRAM_RATE_LIMITED
      ) {
        return INSTAGRAM_RATE_LIMITED;
      }
      if (wall) {
        return wall;
      }
      return (
        apiFailure ||
        'Instagram did not accept this session. Paste sessionid, csrftoken and ds_user_id from a browser where you are logged in.'
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (
        chromiumMissing(err) ||
        /Cannot find module ['"]playwright['"]/i.test(message)
      ) {
        return 'Chromium is not installed, so Instagram could not be opened. On this machine run: pnpm exec playwright install --with-deps chromium';
      }
      console.log(
        `Instagram session check failed: ${message
          .replace(/sessionid=[^;\s]+/gi, 'sessionid=[redacted]')
          .slice(0, 300)}`
      );
      return 'Could not reach Instagram to check this session. Confirm this server can open instagram.com and try again.';
    } finally {
      await context?.close().catch(() => undefined);
      await browser?.close().catch(() => undefined);
    }
  });

export const publishInstagramBrowserPost = (input: {
  session: InstagramSession;
  caption: string;
  files: string[];
  video: boolean;
  username: string;
  coverPath?: string;
  aiLabel?: boolean;
}) =>
  withBrowserLock(async () => {
    let browser: Browser | undefined;
    let context: BrowserContext | undefined;
    let page: Page | undefined;
    try {
      setHeartbeatDetails('instagram-browser: launch');
      const launched = await launchInstagramContext(input.session);
      browser = launched.browser;
      context = launched.context;
      page = await context.newPage();
      page.setDefaultTimeout(45_000);
      page.setDefaultNavigationTimeout(60_000);
      setHeartbeatDetails('instagram-browser: open instagram');
      await page.goto('https://www.instagram.com/', {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      });
      await Promise.race([
        page.locator('[aria-label="New post"]').first().waitFor({ timeout: 20000 }),
        page.locator('input[name="username"]').first().waitFor({ timeout: 20000 }),
      ]).catch(() => undefined);
      return await publishInPage(
        page,
        input.files,
        input.caption,
        input.video,
        input.username,
        input.coverPath,
        input.aiLabel
      );
    } catch (err) {
      const debugPath =
        page && !(err instanceof Disconnect)
          ? await saveComposerDebug(page)
          : undefined;
      if (err instanceof Disconnect || err instanceof BadBody) {
        if (err instanceof BadBody && debugPath) {
          console.log(`Instagram browser publish failed: ${debugPath}`);
        }
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (
        chromiumMissing(err) ||
        /Cannot find module ['"]playwright['"]/i.test(message)
      ) {
        throw composerError(
          'Chromium is not installed, so Instagram could not be opened. On this machine run: pnpm exec playwright install --with-deps chromium'
        );
      }
      console.log(
        `Instagram browser publish failed: ${message
          .replace(/sessionid=[^;\s]+/gi, 'sessionid=[redacted]')
          .slice(0, 500)}${debugPath ? ` ${debugPath}` : ''}`
      );
      throw composerError(
        'Instagram could not be published from the saved browser session. If Instagram asked you to log in, pass a checkpoint, or enter a 2FA code, finish that in your browser and reconnect this channel. Otherwise try again with a JPG, PNG, or MP4.'
      );
    } finally {
      setHeartbeatDetails('instagram-browser: close browser');
      await context?.close().catch(() => undefined);
      await browser?.close().catch(() => undefined);
    }
  });

export const removeTemporaryFiles = (files: string[]) => {
  for (const file of files) {
    rmSync(file, { force: true });
  }
};
