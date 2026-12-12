import { readFileSync, rmSync } from 'fs';

import {
  openComposer,
  postMenuItem,
  saveComposerDebug,
} from './instagram.browser.publish';

type Phase = {
  file: 'immediate' | 'after-post' | 'never';
  menu: 'role-post-post' | 'nav-text' | 'live-neighbor' | false;
  select: boolean;
};

type MockNode = {
  or: (other: unknown) => MockNode;
  and: (other: unknown) => MockNode;
  first: () => MockNode;
  filter: (opts?: unknown) => MockNode;
  count: () => Promise<number>;
  click: (opts?: unknown) => Promise<void>;
  waitFor: (opts?: { timeout?: number; state?: string }) => Promise<void>;
  isVisible: () => Promise<boolean>;
  setInputFiles: (files: string[]) => Promise<void>;
  locator: (selector: string) => MockNode;
  getByText: (text: string | RegExp, opts?: { exact?: boolean }) => MockNode;
};

const harness = (phase: Phase) => {
  const clicks: string[] = [];
  const roles: Array<{ role: string; source: string }> = [];
  const selectors: string[] = [];
  const texts: Array<{ text: string; exact?: boolean }> = [];
  const waits: Array<{ label: string; timeout?: number }> = [];
  let chosen: string[] | undefined;

  const chain = (label: string): MockNode => {
    const node: MockNode = {
      or() {
        return node;
      },
      and() {
        return node;
      },
      first() {
        return node;
      },
      filter() {
        return node;
      },
      async count() {
        if (label === 'clickable' || label.startsWith('post')) {
          return phase.menu ? 1 : 0;
        }
        return 0;
      },
      async click() {
        clicks.push(label === 'clickable' ? 'post' : label);
      },
      async waitFor(opts) {
        waits.push({ label, timeout: opts?.timeout });
        if (label === 'file') {
          if (phase.file === 'immediate') {
            return;
          }
          if (phase.file === 'after-post' && clicks.includes('post')) {
            return;
          }
          throw new Error(
            'locator.waitFor: Timeout 20000ms exceeded - waiting for locator(\'input[type="file"]\').first()'
          );
        }
        if (label.startsWith('post') || label === 'visible') {
          if (!phase.menu) {
            throw new Error('menu missing');
          }
        }
      },
      async isVisible() {
        if (label === 'select') {
          return phase.select;
        }
        return Boolean(phase.menu);
      },
      async setInputFiles() {
        return undefined;
      },
      locator(selector: string) {
        selectors.push(selector);
        if (selector.startsWith('xpath=ancestor-or-self')) {
          return chain('clickable');
        }
        if (selector === ':visible') {
          return chain('visible');
        }
        return chain(label);
      },
      getByText(text: string | RegExp, opts) {
        const value = text instanceof RegExp ? text.source : text;
        texts.push({ text: value, exact: opts?.exact });
        return chain(
          phase.menu === 'nav-text' || phase.menu === 'live-neighbor'
            ? 'post-text'
            : 'post-other'
        );
      },
    };
    return node;
  };

  const page = {
    getByRole(role: string, opts: { name: RegExp | string }) {
      const source =
        opts.name instanceof RegExp ? opts.name.source : String(opts.name);
      roles.push({ role, source });
      if (/new post|create/i.test(source)) {
        return chain('trigger');
      }
      if (source === '^post\\b') {
        return chain(
          phase.menu === 'role-post-post' ? 'post-role' : 'post-role-miss'
        );
      }
      if (/select from computer/i.test(source)) {
        return chain('select');
      }
      return chain('other');
    },
    getByText(text: string | RegExp, opts?: { exact?: boolean }) {
      const value = text instanceof RegExp ? text.source : text;
      texts.push({ text: value, exact: opts?.exact });
      if (/live video/i.test(value)) {
        return chain('live-video');
      }
      if (value === 'Post') {
        return chain(
          phase.menu === 'nav-text' || phase.menu === 'live-neighbor'
            ? 'post-text'
            : 'post-feed'
        );
      }
      return chain('other-text');
    },
    locator(selector: string) {
      selectors.push(selector);
      if (selector.includes('input[type="file"]')) {
        return chain('file');
      }
      if (selector.includes('aria-label') || selector.includes('/create/')) {
        return chain('create-href');
      }
      if (selector === ':visible') {
        return chain('visible');
      }
      if (
        selector.includes('nav') ||
        selector.includes('navigation') ||
        selector.includes('aside')
      ) {
        return chain('nav');
      }
      if (selector === 'div') {
        return chain('div');
      }
      return chain('other');
    },
    async waitForEvent() {
      return {
        async setFiles(files: string[]) {
          chosen = files;
        },
      };
    },
  };

  return {
    page,
    clicks,
    roles,
    selectors,
    texts,
    waits,
    chosen: () => chosen,
  };
};

describe('postMenuItem', () => {
  it('matches accessible names like "Post Post" with /^post\\b/i', () => {
    const { page, roles } = harness({
      file: 'immediate',
      menu: 'role-post-post',
      select: false,
    });
    postMenuItem(page as never);
    expect(
      roles.some((item) => item.role === 'link' && item.source === '^post\\b')
    ).toBe(true);
    expect(
      roles.some((item) => item.role === 'button' && item.source === '^post\\b')
    ).toBe(true);
    expect(
      roles.some(
        (item) => item.role === 'menuitem' && item.source === '^post\\b'
      )
    ).toBe(true);
    expect(roles.every((item) => item.source !== '^post$')).toBe(true);
  });

  it('falls back to exact Post text outside role=menu', () => {
    const { page, selectors, texts } = harness({
      file: 'immediate',
      menu: 'nav-text',
      select: false,
    });
    postMenuItem(page as never);
    expect(selectors).toContain('nav, [role="navigation"], aside');
    expect(texts).toContainEqual({ text: 'Post', exact: true });
    expect(selectors).not.toContain(
      '[role="menu"] span, [role="dialog"] span'
    );
  });
});

describe('openComposer', () => {
  it('matches New post and Create, case-insensitive', async () => {
    const { page, roles, clicks, selectors } = harness({
      file: 'immediate',
      menu: 'role-post-post',
      select: false,
    });
    const input = await openComposer(page as never);
    await input.setInputFiles(['/tmp/photo.jpg']);
    const trigger = roles.find((item) => item.role === 'link');
    expect(trigger?.source).toBe('^(?:new post|create)$');
    expect(
      roles.some(
        (item) => item.role === 'button' && item.source === trigger?.source
      )
    ).toBe(true);
    expect(selectors).toContain(
      '[aria-label="New post" i], [aria-label="Create" i]'
    );
    expect(clicks).toEqual(['trigger']);
  });

  it('clicks the Post submenu item when the accessible name is "Post Post"', async () => {
    const { page, clicks, roles, waits } = harness({
      file: 'after-post',
      menu: 'role-post-post',
      select: false,
    });
    const input = await openComposer(page as never);
    await input.setInputFiles(['/tmp/photo.jpg']);
    expect(clicks[0]).toBe('trigger');
    expect(clicks).toContain('post');
    expect(
      roles.some((item) => item.role === 'link' && item.source === '^post\\b')
    ).toBe(true);
    expect(
      waits.some(
        (item) => item.label.startsWith('post') && item.timeout === 8000
      )
    ).toBe(true);
  });

  it('clicks exact Post text in a sidebar submenu without role=menu', async () => {
    const { page, clicks, selectors } = harness({
      file: 'after-post',
      menu: 'nav-text',
      select: false,
    });
    await openComposer(page as never);
    expect(clicks[0]).toBe('trigger');
    expect(clicks).toContain('post');
    expect(selectors).toContain('nav, [role="navigation"], aside');
    expect(selectors).not.toContain(
      '[role="menu"] span, [role="dialog"] span'
    );
  });

  it('uses Select from computer when no file input attaches', async () => {
    const { page, clicks, chosen } = harness({
      file: 'never',
      menu: false,
      select: true,
    });
    const input = await openComposer(page as never);
    await input.setInputFiles(['/tmp/clip.mp4']);
    expect(clicks).toContain('select');
    expect(chosen()).toEqual(['/tmp/clip.mp4']);
  });

  it('still throws the file-input timeout when neither fallback is available', async () => {
    const { page } = harness({
      file: 'never',
      menu: false,
      select: false,
    });
    await expect(openComposer(page as never)).rejects.toThrow(
      /input\[type="file"\]/
    );
  });
});

describe('saveComposerDebug', () => {
  it('writes a full-page screenshot and the url without session cookies', async () => {
    const shots: Array<{ path?: string; fullPage?: boolean }> = [];
    const page = {
      url: () =>
        'https://www.instagram.com/create/?sessionid=secret-value&csrftoken=csrf-value',
      screenshot: async (opts: { path?: string; fullPage?: boolean }) => {
        shots.push(opts);
      },
    };
    const png = await saveComposerDebug(page as never);
    expect(png).toMatch(/^\/tmp\/instagram-debug-\d+\.png$/);
    expect(shots[0]?.fullPage).toBe(true);
    expect(shots[0]?.path).toBe(png);
    const txt = String(png).replace(/\.png$/, '.txt');
    const body = readFileSync(txt, 'utf8');
    expect(body).toBe(
      'https://www.instagram.com/create/?sessionid=[redacted]&csrftoken=[redacted]'
    );
    expect(body).not.toContain('secret-value');
    expect(body).not.toContain('csrf-value');
    rmSync(txt, { force: true });
  });
});
