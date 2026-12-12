import { readFileSync, rmSync } from 'fs';

import {
  advanceToCaption,
  dismissInterstitials,
  openComposer,
  postMenuItem,
  saveComposerDebug,
  waitForReelsInterstitial,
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

const reelsPage = (opts: {
  strategy: 'role' | 'text-ancestor' | 'css' | 'mouse' | 'enter';
}) => {
  const logs: string[] = [];
  const strategies: string[] = [];
  let headingVisible = true;
  let paused = 0;
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };

  const okNode = {
    last() {
      return okNode;
    },
    first() {
      return okNode;
    },
    async click(clickOpts?: { force?: boolean }) {
      strategies.push(`click:${opts.strategy}:${Boolean(clickOpts?.force)}`);
      if (
        opts.strategy === 'role' ||
        opts.strategy === 'text-ancestor' ||
        opts.strategy === 'css'
      ) {
        headingVisible = false;
      }
    },
    async count() {
      return opts.strategy === 'text-ancestor' ? 1 : 0;
    },
    locator(selector: string) {
      if (selector.startsWith('xpath=ancestor-or-self')) {
        return okNode;
      }
      return okNode;
    },
    async boundingBox() {
      if (opts.strategy !== 'mouse') {
        return null;
      }
      return { x: 10, y: 20, width: 100, height: 40 };
    },
    async isVisible() {
      return headingVisible;
    },
  };

  const page = {
    getByRole(role: string, nameOpts: { name: string; exact?: boolean }) {
      if (
        role === 'button' &&
        nameOpts.name === 'OK' &&
        nameOpts.exact &&
        opts.strategy === 'role'
      ) {
        return okNode;
      }
      return {
        last() {
          return {
            async click() {
              throw new Error('no role ok');
            },
          };
        },
      };
    },
    getByText(text: string, textOpts?: { exact?: boolean }) {
      if (text === 'Video posts are now shared as reels') {
        return {
          first() {
            return {
              async isVisible() {
                return headingVisible;
              },
            };
          },
        };
      }
      if (text === 'OK' && textOpts?.exact) {
        if (opts.strategy === 'text-ancestor' || opts.strategy === 'mouse') {
          return okNode;
        }
        return {
          last() {
            return {
              async click() {
                throw new Error('no text ok');
              },
              async boundingBox() {
                return null;
              },
              locator() {
                return {
                  async count() {
                    return 0;
                  },
                  first() {
                    return {
                      async click() {
                        throw new Error('no ancestor');
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      return {
        first() {
          return {
            async isVisible() {
              return false;
            },
          };
        },
        last() {
          return {
            async click() {
              throw new Error('missing');
            },
            async boundingBox() {
              return null;
            },
          };
        },
      };
    },
    locator(selector: string) {
      if (
        selector.includes('button:has-text("OK")') &&
        opts.strategy === 'css'
      ) {
        return okNode;
      }
      return {
        last() {
          return {
            async click() {
              throw new Error('no css ok');
            },
          };
        },
      };
    },
    mouse: {
      async click(x: number, y: number) {
        strategies.push(`mouse:${x}:${y}`);
        if (opts.strategy === 'mouse') {
          headingVisible = false;
        }
      },
    },
    keyboard: {
      async press(key: string) {
        strategies.push(`key:${key}`);
        if (opts.strategy === 'enter') {
          headingVisible = false;
        }
      },
    },
    async waitForTimeout(ms: number) {
      paused += ms;
    },
  };

  return {
    page,
    logs,
    strategies,
    get paused() {
      return paused;
    },
    get headingVisible() {
      return headingVisible;
    },
    set headingVisible(value: boolean) {
      headingVisible = value;
    },
    restore() {
      console.log = originalLog;
    },
  };
};

describe('dismissInterstitials', () => {
  it('force-clicks the exact OK button role when the reels heading is visible', async () => {
    const harness = reelsPage({ strategy: 'role' });
    try {
      const dismissed = await dismissInterstitials(harness.page as never);
      expect(dismissed).toBe(true);
      expect(harness.strategies.some((item) => item.startsWith('click:role:true'))).toBe(
        true
      );
      expect(harness.logs.some((line) => line.includes('role-button-ok'))).toBe(
        true
      );
      expect(harness.paused).toBe(700);
    } finally {
      harness.restore();
    }
  });

  it('falls through to mouse click and Enter until the reels heading is gone', async () => {
    const harness = reelsPage({ strategy: 'enter' });
    try {
      const dismissed = await dismissInterstitials(harness.page as never);
      expect(dismissed).toBe(true);
      expect(harness.strategies).toContain('key:Enter');
      expect(harness.logs.some((line) => line.includes('keyboard-enter'))).toBe(
        true
      );
    } finally {
      harness.restore();
    }
  });

  it('polls after upload until the delayed reels modal can be dismissed', async () => {
    const harness = reelsPage({ strategy: 'role' });
    harness.headingVisible = false;
    let ticks = 0;
    const originalWait = harness.page.waitForTimeout;
    harness.page.waitForTimeout = async (ms: number) => {
      ticks += 1;
      if (ticks === 2) {
        harness.headingVisible = true;
      }
      return originalWait(ms);
    };
    try {
      const dismissed = await waitForReelsInterstitial(harness.page as never);
      expect(dismissed).toBe(true);
      expect(ticks).toBeGreaterThanOrEqual(2);
      expect(harness.logs.some((line) => line.includes('role-button-ok'))).toBe(
        true
      );
    } finally {
      harness.restore();
    }
  });

  it('dismisses the reels modal inside advanceToCaption without consuming a step', async () => {
    const harness = reelsPage({ strategy: 'role' });
    let captionVisible = false;
    let nextCalls = 0;
    const page = {
      ...harness.page,
      getByRole(role: string, nameOpts: { name: string | RegExp; exact?: boolean }) {
        if (
          role === 'button' &&
          nameOpts.name instanceof RegExp &&
          nameOpts.name.source === '^next$'
        ) {
          nextCalls += 1;
          return {
            first() {
              return {
                async isVisible() {
                  return false;
                },
              };
            },
          };
        }
        return harness.page.getByRole(role, nameOpts as { name: string; exact?: boolean });
      },
      locator(selector: string) {
        if (selector.includes('caption') || selector.includes('Write a caption')) {
          return {
            first() {
              return {
                async isVisible() {
                  return captionVisible;
                },
              };
            },
          };
        }
        return harness.page.locator(selector);
      },
      async waitForFunction() {
        throw new Error('timeout');
      },
      async waitForTimeout(ms: number) {
        if (!harness.headingVisible) {
          captionVisible = true;
        }
        return harness.page.waitForTimeout(ms);
      },
    };
    try {
      const originalDismissLog = console.log;
      const seen: string[] = [];
      console.log = (...args: unknown[]) => {
        seen.push(args.map(String).join(' '));
        if (seen.at(-1)?.includes('role-button-ok')) {
          captionVisible = true;
        }
      };
      const caption = await advanceToCaption(page as never, true);
      console.log = originalDismissLog;
      expect(seen.some((line) => line.includes('role-button-ok'))).toBe(true);
      expect(nextCalls).toBe(0);
      expect(await caption.isVisible()).toBe(true);
    } finally {
      harness.restore();
    }
  });
});

describe('saveComposerDebug', () => {
  it('writes a screenshot, redacted url, and dialog outerHTML without cookies', async () => {
    const shots: Array<{ path?: string; fullPage?: boolean }> = [];
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    };
    const page = {
      url: () =>
        'https://www.instagram.com/create/?sessionid=secret-value&csrftoken=csrf-value',
      screenshot: async (opts: { path?: string; fullPage?: boolean }) => {
        shots.push(opts);
      },
      locator(selector: string) {
        expect(selector).toBe('[role="dialog"]');
        return {
          async count() {
            return 1;
          },
          nth() {
            return {
              async evaluate() {
                return '<div role="dialog">Video posts are now shared as reels<button>OK</button>sessionid=secret-value</div>';
              },
            };
          },
        };
      },
    };
    try {
      const paths = await saveComposerDebug(page as never);
      expect(paths).toMatch(
        /^\/tmp\/instagram-debug-\d+\.png \/tmp\/instagram-debug-\d+\.html$/
      );
      const png = String(paths).split(' ')[0];
      const htmlPath = String(paths).split(' ')[1];
      expect(shots[0]?.fullPage).toBe(true);
      expect(shots[0]?.path).toBe(png);
      const txt = png.replace(/\.png$/, '.txt');
      const body = readFileSync(txt, 'utf8');
      expect(body).toContain('sessionid=[redacted]');
      expect(body).not.toContain('secret-value');
      const html = readFileSync(htmlPath, 'utf8');
      expect(html).toContain('shared as reels');
      expect(html).toContain('sessionid=[redacted]');
      expect(html).not.toContain('secret-value');
      expect(logs.some((line) => line.includes(htmlPath))).toBe(true);
      rmSync(txt, { force: true });
      rmSync(htmlPath, { force: true });
    } finally {
      console.log = originalLog;
    }
  });
});
