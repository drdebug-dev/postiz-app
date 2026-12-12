import { readFileSync, rmSync } from 'fs';

import {
  advanceToCaption,
  dismissInterstitials,
  enableInstagramAiLabel,
  openComposer,
  postMenuItem,
  saveComposerDebug,
  selectCropAspect,
  uploadVideoCover,
  waitForReelsInterstitial,
  waitForShareOutcome,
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

const sharePage = (opts: {
  mode: 'success-text' | 'sharing-then-gone' | 'failed' | 'timeout';
}) => {
  const logs: string[] = [];
  const clicks: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };
  let polls = 0;
  let sharing = opts.mode === 'sharing-then-gone' || opts.mode === 'timeout';
  let success = opts.mode === 'success-text';
  let failed = opts.mode === 'failed';
  let now = 1_000_000;
  const originalNow = Date.now;
  Date.now = () => now;

  const visibleNode = (visible: () => boolean) => ({
    first() {
      return this;
    },
    async isVisible() {
      return visible();
    },
  });

  const page = {
    locator(selector: string) {
      if (selector.includes("Post couldn't be shared")) {
        return visibleNode(() => failed);
      }
      if (selector.includes('aria-label="Sharing"')) {
        return visibleNode(() => sharing);
      }
      if (selector === '[role="dialog"]') {
        return {
          async count() {
            return 1;
          },
          nth() {
            return {
              async evaluate() {
                return '<div role="dialog" aria-label="Sharing">spinner</div>';
              },
            };
          },
        };
      }
      return visibleNode(() => false);
    },
    getByRole(role: string, nameOpts: { name: string | RegExp }) {
      const name = String(nameOpts.name);
      if (role === 'heading' && /Sharing/i.test(name)) {
        return visibleNode(() => sharing);
      }
      return visibleNode(() => false);
    },
    getByText(text: string | RegExp) {
      const source = text instanceof RegExp ? text.source : text;
      if (/Post shared|Your post has been shared|Reel shared/i.test(source)) {
        return visibleNode(() => success);
      }
      if (/Post couldn't be shared/i.test(source)) {
        return visibleNode(() => failed);
      }
      if (/^Sharing$/i.test(source) || source === '^Sharing$') {
        return visibleNode(() => sharing);
      }
      if (source.includes('Try again') || /try again/i.test(source)) {
        return {
          first() {
            return {
              async isVisible() {
                return failed;
              },
              async click() {
                clicks.push('try-again');
              },
            };
          },
        };
      }
      return visibleNode(() => false);
    },
    async waitForTimeout(ms: number) {
      polls += 1;
      if (opts.mode === 'sharing-then-gone' && polls >= 2) {
        sharing = false;
        success = true;
      }
      if (opts.mode === 'timeout') {
        now += 3 * 60 * 1000;
      } else {
        now += ms;
      }
    },
    async screenshot() {
      return undefined;
    },
    url: () => 'https://www.instagram.com/',
  };

  return {
    page,
    logs,
    clicks,
    restore() {
      console.log = originalLog;
      Date.now = originalNow;
    },
  };
};

describe('waitForShareOutcome', () => {
  it('waits while Sharing is visible then succeeds on shared text', async () => {
    const harness = sharePage({ mode: 'sharing-then-gone' });
    try {
      await expect(
        waitForShareOutcome(harness.page as never, false)
      ).resolves.toBe('success');
      expect(
        harness.logs.some((line) => line.includes('share clicked'))
      ).toBe(true);
      expect(
        harness.logs.some((line) => line.includes('sharing visible'))
      ).toBe(true);
      expect(
        harness.logs.some((line) => line.includes('sharing finished'))
      ).toBe(true);
    } finally {
      harness.restore();
    }
  });

  it('throws Post couldn\'t be shared without clicking Try again', async () => {
    const harness = sharePage({ mode: 'failed' });
    try {
      await expect(
        waitForShareOutcome(harness.page as never, false)
      ).rejects.toThrow("Post couldn't be shared");
      expect(harness.clicks).not.toContain('try-again');
      expect(
        harness.logs.some((line) => line.includes('sharing failed'))
      ).toBe(true);
    } finally {
      harness.restore();
    }
  });

  it('throws after the image timeout while Sharing remains visible', async () => {
    const harness = sharePage({ mode: 'timeout' });
    try {
      await expect(
        waitForShareOutcome(harness.page as never, false)
      ).rejects.toThrow('Instagram was still sharing after 2 minutes');
      expect(
        harness.logs.some((line) => line.includes('sharing timed out'))
      ).toBe(true);
    } finally {
      harness.restore();
    }
  });
});

const cropPage = (opts: {
  toggle: boolean;
  original?: boolean;
  portrait?: boolean;
  ratios?: string[];
}) => {
  const logs: string[] = [];
  const clicks: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };
  let menuOpen = false;
  const ratios = opts.ratios || ['Original', '1:1', '9:16', '4:5', '16:9'];

  const optionNode = (label: string) => ({
    first() {
      return this;
    },
    async isVisible() {
      return menuOpen && ratios.includes(label);
    },
    async click() {
      clicks.push(label);
      menuOpen = false;
    },
    async count() {
      return menuOpen && ratios.includes(label) ? 1 : 0;
    },
    locator() {
      return this;
    },
  });

  const page = {
    getByRole(role: string, nameOpts: { name: string | RegExp }) {
      const name = nameOpts.name;
      if (
        role === 'button' &&
        name instanceof RegExp &&
        /select crop/i.test(name.source)
      ) {
        return {
          first() {
            return {
              async isVisible() {
                return opts.toggle;
              },
              async click() {
                clicks.push('crop-toggle');
                menuOpen = true;
              },
            };
          },
        };
      }
      if (
        (role === 'button' || role === 'menuitem') &&
        name instanceof RegExp
      ) {
        const label = ratios.find((item) => name.test(item));
        if (label) {
          if (label === 'Original' && opts.original === false) {
            return optionNode('__missing__');
          }
          return optionNode(label);
        }
      }
      return {
        first() {
          return {
            async isVisible() {
              return false;
            },
          };
        },
      };
    },
    getByText(text: string, textOpts?: { exact?: boolean }) {
      if (typeof text === 'string' && ratios.includes(text)) {
        if (text === 'Original' && opts.original === false) {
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
        return optionNode(text);
      }
      return {
        first() {
          return {
            async isVisible() {
              return false;
            },
            locator() {
              return {
                async count() {
                  return 0;
                },
                first() {
                  return {
                    async click() {
                      return undefined;
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
    locator(selector: string) {
      if (selector.includes('crop')) {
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
      if (selector.startsWith('xpath=ancestor-or-self')) {
        return {
          async count() {
            return 0;
          },
          first() {
            return {
              async click() {
                return undefined;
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
      };
    },
    async evaluate() {
      if (opts.portrait) {
        return { width: 720, height: 1280 };
      }
      return { width: 1280, height: 720 };
    },
    async waitForTimeout() {
      return undefined;
    },
  };

  return {
    page,
    logs,
    clicks,
    restore() {
      console.log = originalLog;
    },
  };
};

describe('selectCropAspect', () => {
  it('clicks Original when the crop toggle is present', async () => {
    const harness = cropPage({ toggle: true });
    try {
      await expect(selectCropAspect(harness.page as never)).resolves.toBe(
        'Original'
      );
      expect(harness.clicks).toEqual(['crop-toggle', 'Original']);
      expect(
        harness.logs.some((line) =>
          line.includes('Instagram crop set to Original')
        )
      ).toBe(true);
    } finally {
      harness.restore();
    }
  });

  it('falls back to 9:16 for portrait media when Original is missing', async () => {
    const harness = cropPage({
      toggle: true,
      original: false,
      portrait: true,
      ratios: ['1:1', '9:16', '4:5'],
    });
    try {
      await expect(selectCropAspect(harness.page as never)).resolves.toBe(
        '9:16'
      );
      expect(harness.clicks).toContain('9:16');
      expect(
        harness.logs.some((line) => line.includes('Instagram crop set to 9:16'))
      ).toBe(true);
    } finally {
      harness.restore();
    }
  });

  it('logs and continues when the crop toggle is missing', async () => {
    const harness = cropPage({ toggle: false });
    try {
      await expect(
        selectCropAspect(harness.page as never)
      ).resolves.toBeUndefined();
      expect(harness.clicks).toEqual([]);
      expect(
        harness.logs.some((line) => line.includes('crop toggle not found'))
      ).toBe(true);
    } finally {
      harness.restore();
    }
  });
});

describe('advanceToCaption crop', () => {
  it('selects crop before the first Next click', async () => {
    const order: string[] = [];
    let captionVisible = false;
    let nextEnabled = true;
    const page = {
      getByText() {
        return {
          first() {
            return {
              async isVisible() {
                return false;
              },
            };
          },
          or() {
            return this.first();
          },
        };
      },
      getByRole(role: string, nameOpts: { name: string | RegExp }) {
        if (
          role === 'button' &&
          nameOpts.name instanceof RegExp &&
          /select crop/i.test(nameOpts.name.source)
        ) {
          return {
            first() {
              return {
                async isVisible() {
                  return true;
                },
                async click() {
                  order.push('crop');
                },
              };
            },
          };
        }
        if (
          role === 'button' &&
          nameOpts.name instanceof RegExp &&
          nameOpts.name.source === '^Original'
        ) {
          return {
            first() {
              return {
                async isVisible() {
                  return order.includes('crop');
                },
                async click() {
                  order.push('Original');
                },
              };
            },
          };
        }
        if (
          role === 'button' &&
          nameOpts.name instanceof RegExp &&
          nameOpts.name.source === '^next$'
        ) {
          return {
            first() {
              return {
                async isVisible() {
                  return nextEnabled;
                },
                async click() {
                  order.push('next');
                  nextEnabled = false;
                  captionVisible = true;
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
        };
      },
      locator(selector: string) {
        if (selector.includes('caption') || selector.includes('textbox')) {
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
        if (selector.includes('crop')) {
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
        return {
          first() {
            return {
              async isVisible() {
                return false;
              },
            };
          },
        };
      },
      async waitForFunction(
        _fn: unknown,
        _arg: unknown,
        opts?: { timeout?: number }
      ) {
        if (!nextEnabled) {
          throw new Error('timeout');
        }
        if (opts?.timeout && opts.timeout < 1000) {
          throw new Error('timeout');
        }
      },
      async waitForTimeout() {
        return undefined;
      },
      async evaluate() {
        return { width: 1000, height: 1000 };
      },
    };
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    };
    try {
      const caption = await advanceToCaption(page as never, false);
      expect(await caption.isVisible()).toBe(true);
      expect(order.indexOf('crop')).toBeLessThan(order.indexOf('next'));
      expect(order).toContain('Original');
      expect(
        logs.some((line) => line.includes('Instagram crop set to Original'))
      ).toBe(true);
    } finally {
      console.log = originalLog;
    }
  });
});

const coverPage = (opts: {
  section: boolean;
  mode: 'input' | 'chooser' | 'missing-input' | 'preview-stuck';
}) => {
  const logs: string[] = [];
  const uploaded: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };
  let preview = 'before';
  let previewTicks = 0;

  const chain = (label: string): any => {
    const node: any = {
      or(other: unknown) {
        return other || node;
      },
      and() {
        return node;
      },
      first() {
        return node;
      },
      last() {
        return node;
      },
      locator(selector: string) {
        if (selector.includes('input[type="file"][accept*="image"]')) {
          return chain('cover-input');
        }
        if (selector.startsWith('xpath=ancestor')) {
          return chain('cover-root');
        }
        if (selector.includes('[role="dialog"]')) {
          return chain('dialog');
        }
        return chain(label);
      },
      getByRole(role: string, nameOpts: { name: string | RegExp }) {
        const source =
          nameOpts.name instanceof RegExp
            ? nameOpts.name.source
            : String(nameOpts.name);
        if (/select from computer/i.test(source)) {
          return chain('select');
        }
        if (/cover photo|^cover$/i.test(source)) {
          return chain('cover-label');
        }
        return chain('other-role');
      },
      getByText(text: string | RegExp) {
        const source = text instanceof RegExp ? text.source : text;
        if (/select from computer/i.test(source)) {
          return chain('select');
        }
        if (/cover photo|^cover$/i.test(source)) {
          return chain('cover-label');
        }
        return chain('other-text');
      },
      async isVisible() {
        if (label === 'cover-label') {
          return opts.section;
        }
        if (label === 'select') {
          return opts.mode === 'chooser' || opts.mode === 'preview-stuck';
        }
        return false;
      },
      async waitFor(waitOpts?: { state?: string; timeout?: number }) {
        if (label === 'cover-input') {
          if (opts.mode === 'input' || opts.mode === 'preview-stuck') {
            return;
          }
          throw new Error('cover input missing');
        }
        if (waitOpts?.timeout && waitOpts.timeout < 100) {
          throw new Error('timeout');
        }
      },
      async setInputFiles(files: string | string[]) {
        uploaded.push(...(Array.isArray(files) ? files : [files]));
        if (opts.mode !== 'preview-stuck') {
          preview = 'after';
        }
      },
      async click() {
        if (label === 'select' && opts.mode === 'chooser') {
          preview = 'after';
        }
      },
      async count() {
        return 0;
      },
      nth() {
        return {
          async evaluate() {
            return '<div role="dialog">cover</div>';
          },
        };
      },
    };
    return node;
  };

  const page = {
    getByText(text: string | RegExp) {
      const source = text instanceof RegExp ? text.source : text;
      if (/cover photo|^cover$/i.test(source)) {
        return chain('cover-label');
      }
      if (/select from computer/i.test(source)) {
        return chain('select');
      }
      return chain('other-text');
    },
    getByRole(role: string, nameOpts: { name: string | RegExp }) {
      const source =
        nameOpts.name instanceof RegExp
          ? nameOpts.name.source
          : String(nameOpts.name);
      if (/cover photo|^cover$/i.test(source)) {
        return chain('cover-label');
      }
      if (/select from computer/i.test(source)) {
        return chain('select');
      }
      return chain('other-role');
    },
    locator(selector: string) {
      if (selector.includes('input[type="file"][accept*="image"]')) {
        return chain('cover-input');
      }
      if (selector.includes('[role="dialog"]')) {
        return chain('dialog');
      }
      return chain('other');
    },
    async waitForEvent(event: string) {
      if (event !== 'filechooser') {
        throw new Error(`unexpected ${event}`);
      }
      if (opts.mode !== 'chooser') {
        throw new Error('no chooser');
      }
      return {
        async setFiles(files: string | string[]) {
          uploaded.push(...(Array.isArray(files) ? files : [files]));
          preview = 'after';
        },
      };
    },
    async evaluate() {
      return preview;
    },
    async waitForTimeout() {
      previewTicks += 1;
      if (opts.mode === 'preview-stuck' && previewTicks > 30) {
        return;
      }
    },
    async screenshot() {
      return undefined;
    },
    url: () => 'https://www.instagram.com/',
  };

  return {
    page,
    logs,
    uploaded,
    restore() {
      console.log = originalLog;
    },
  };
};

describe('uploadVideoCover', () => {
  it('uploads via an image file input in the cover section', async () => {
    const harness = coverPage({ section: true, mode: 'input' });
    try {
      await expect(
        uploadVideoCover(harness.page as never, '/tmp/cover.jpg')
      ).resolves.toBe(true);
      expect(harness.uploaded).toEqual(['/tmp/cover.jpg']);
      expect(
        harness.logs.some((line) => line.includes('Instagram cover uploaded'))
      ).toBe(true);
    } finally {
      harness.restore();
    }
  });

  it('uploads via Select from computer and filechooser', async () => {
    const harness = coverPage({ section: true, mode: 'chooser' });
    try {
      await expect(
        uploadVideoCover(harness.page as never, '/tmp/cover.png')
      ).resolves.toBe(true);
      expect(harness.uploaded).toEqual(['/tmp/cover.png']);
      expect(
        harness.logs.some((line) => line.includes('Instagram cover uploaded'))
      ).toBe(true);
    } finally {
      harness.restore();
    }
  });

  it('skips when the cover section is missing', async () => {
    const harness = coverPage({ section: false, mode: 'input' });
    try {
      await expect(
        uploadVideoCover(harness.page as never, '/tmp/cover.jpg')
      ).resolves.toBe(false);
      expect(harness.uploaded).toEqual([]);
      expect(
        harness.logs.some((line) =>
          line.includes('Instagram cover skipped: cover section not found')
        )
      ).toBe(true);
    } finally {
      harness.restore();
    }
  });

  it('skips when there is no cover path', async () => {
    const harness = coverPage({ section: true, mode: 'input' });
    try {
      await expect(uploadVideoCover(harness.page as never, '')).resolves.toBe(
        false
      );
      expect(
        harness.logs.some((line) =>
          line.includes('Instagram cover skipped: no cover')
        )
      ).toBe(true);
    } finally {
      harness.restore();
    }
  });
});

describe('advanceToCaption cover', () => {
  it('uploads cover after crop and before Next when Cover UI is present', async () => {
    const order: string[] = [];
    let captionVisible = false;
    let nextClicks = 0;
    let coverVisible = false;
    let preview = 'before';
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    };

    const page = {
      getByText(text: string | RegExp) {
        const source = text instanceof RegExp ? text.source : text;
        if (/cover photo|^cover$/i.test(source)) {
          return {
            or() {
              return this;
            },
            first() {
              return {
                async isVisible() {
                  return coverVisible;
                },
                locator() {
                  return {
                    or(other: unknown) {
                      return other;
                    },
                    getByRole() {
                      return {
                        or() {
                          return {
                            or() {
                              return {
                                or() {
                                  return {
                                    first() {
                                      return {
                                        async isVisible() {
                                          return false;
                                        },
                                      };
                                    },
                                  };
                                },
                              };
                            },
                          };
                        },
                        first() {
                          return {
                            async isVisible() {
                              return false;
                            },
                          };
                        },
                      };
                    },
                    locator(selector: string) {
                      if (selector.includes('accept*="image"')) {
                        return {
                          or() {
                            return {
                              first() {
                                return {
                                  async waitFor() {
                                    return undefined;
                                  },
                                  async setInputFiles(path: string) {
                                    order.push('cover');
                                    preview = `after:${path}`;
                                  },
                                };
                              },
                            };
                          },
                          first() {
                            return {
                              async waitFor() {
                                return undefined;
                              },
                              async setInputFiles(path: string) {
                                order.push('cover');
                                preview = `after:${path}`;
                              },
                            };
                          },
                        };
                      }
                      return {
                        or(other: unknown) {
                          return other;
                        },
                        first() {
                          return {
                            async isVisible() {
                              return false;
                            },
                          };
                        },
                      };
                    },
                    getByText() {
                      return {
                        or() {
                          return {
                            first() {
                              return {
                                async isVisible() {
                                  return false;
                                },
                              };
                            },
                          };
                        },
                        first() {
                          return {
                            async isVisible() {
                              return false;
                            },
                          };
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
          or() {
            return {
              first() {
                return {
                  async isVisible() {
                    return false;
                  },
                };
              },
            };
          },
        };
      },
      getByRole(role: string, nameOpts: { name: string | RegExp }) {
        const name = nameOpts.name;
        if (
          role === 'heading' &&
          name instanceof RegExp &&
          /cover photo|^cover$/i.test(name.source)
        ) {
          return {
            first() {
              return {
                async isVisible() {
                  return coverVisible;
                },
              };
            },
          };
        }
        if (
          role === 'button' &&
          name instanceof RegExp &&
          /select crop/i.test(name.source)
        ) {
          return {
            first() {
              return {
                async isVisible() {
                  return !coverVisible && !captionVisible;
                },
                async click() {
                  order.push('crop');
                },
              };
            },
          };
        }
        if (
          role === 'button' &&
          name instanceof RegExp &&
          name.source === '^Original'
        ) {
          return {
            first() {
              return {
                async isVisible() {
                  return order.includes('crop') && !coverVisible;
                },
                async click() {
                  order.push('Original');
                },
              };
            },
          };
        }
        if (
          role === 'button' &&
          name instanceof RegExp &&
          name.source === '^next$'
        ) {
          return {
            first() {
              return {
                async isVisible() {
                  return !captionVisible;
                },
                async click() {
                  order.push('next');
                  nextClicks += 1;
                  if (nextClicks === 1) {
                    coverVisible = true;
                  } else {
                    coverVisible = false;
                    captionVisible = true;
                  }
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
        };
      },
      locator(selector: string) {
        if (selector.includes('caption') || selector.includes('textbox')) {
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
        if (selector.includes('accept*="image"')) {
          return {
            first() {
              return {
                async waitFor() {
                  return undefined;
                },
                async setInputFiles(path: string) {
                  order.push('cover');
                  preview = `after:${path}`;
                },
              };
            },
          };
        }
        if (selector.includes('crop')) {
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
        if (selector.includes('[role="dialog"]')) {
          return {
            first() {
              return {
                locator(inner: string) {
                  if (inner.includes('accept*="image"')) {
                    return {
                      or() {
                        return {
                          first() {
                            return {
                              async waitFor() {
                                return undefined;
                              },
                              async setInputFiles(path: string) {
                                order.push('cover');
                                preview = `after:${path}`;
                              },
                            };
                          },
                        };
                      },
                      first() {
                        return {
                          async waitFor() {
                            return undefined;
                          },
                          async setInputFiles(path: string) {
                            order.push('cover');
                            preview = `after:${path}`;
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
                  };
                },
                getByRole() {
                  return {
                    or() {
                      return {
                        or() {
                          return {
                            or() {
                              return {
                                first() {
                                  return {
                                    async isVisible() {
                                      return false;
                                    },
                                  };
                                },
                              };
                            },
                          };
                        },
                      };
                    },
                    first() {
                      return {
                        async isVisible() {
                          return false;
                        },
                      };
                    },
                  };
                },
                getByText() {
                  return {
                    or() {
                      return {
                        first() {
                          return {
                            async isVisible() {
                              return false;
                            },
                          };
                        },
                      };
                    },
                    first() {
                      return {
                        async isVisible() {
                          return false;
                        },
                      };
                    },
                  };
                },
              };
            },
            async count() {
              return 0;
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
        };
      },
      async waitForFunction() {
        if (captionVisible) {
          throw new Error('timeout');
        }
      },
      async waitForTimeout() {
        return undefined;
      },
      async evaluate() {
        if (order.includes('crop') && !order.includes('cover')) {
          return { width: 1000, height: 1000 };
        }
        return preview;
      },
      async screenshot() {
        return undefined;
      },
      url: () => 'https://www.instagram.com/',
    };

    try {
      const caption = await advanceToCaption(
        page as never,
        true,
        '/tmp/cover.jpg'
      );
      expect(await caption.isVisible()).toBe(true);
      expect(order.indexOf('crop')).toBeLessThan(order.indexOf('cover'));
      expect(order.indexOf('cover')).toBeLessThan(
        order.lastIndexOf('next')
      );
      expect(
        logs.some((line) => line.includes('Instagram cover uploaded'))
      ).toBe(true);
    } finally {
      console.log = originalLog;
    }
  });

  it('logs and continues when coverPath is set but Cover UI never appears', async () => {
    let captionVisible = false;
    let nextEnabled = true;
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    };
    const page = {
      getByText() {
        return {
          or() {
            return this;
          },
          first() {
            return {
              async isVisible() {
                return false;
              },
              locator() {
                return {
                  or(other: unknown) {
                    return other;
                  },
                };
              },
            };
          },
        };
      },
      getByRole(role: string, nameOpts: { name: string | RegExp }) {
        if (
          role === 'button' &&
          nameOpts.name instanceof RegExp &&
          /select crop/i.test(nameOpts.name.source)
        ) {
          return {
            first() {
              return {
                async isVisible() {
                  return true;
                },
                async click() {
                  return undefined;
                },
              };
            },
          };
        }
        if (
          role === 'button' &&
          nameOpts.name instanceof RegExp &&
          nameOpts.name.source === '^Original'
        ) {
          return {
            first() {
              return {
                async isVisible() {
                  return true;
                },
                async click() {
                  return undefined;
                },
              };
            },
          };
        }
        if (
          role === 'button' &&
          nameOpts.name instanceof RegExp &&
          nameOpts.name.source === '^next$'
        ) {
          return {
            first() {
              return {
                async isVisible() {
                  return nextEnabled;
                },
                async click() {
                  nextEnabled = false;
                  captionVisible = true;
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
        };
      },
      locator(selector: string) {
        if (selector.includes('caption') || selector.includes('textbox')) {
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
        return {
          first() {
            return {
              async isVisible() {
                return false;
              },
            };
          },
        };
      },
      async waitForFunction() {
        if (!nextEnabled) {
          throw new Error('timeout');
        }
      },
      async waitForTimeout() {
        return undefined;
      },
      async evaluate() {
        return { width: 1000, height: 1000 };
      },
    };
    try {
      const caption = await advanceToCaption(
        page as never,
        true,
        '/tmp/cover.jpg'
      );
      expect(await caption.isVisible()).toBe(true);
      expect(
        logs.some((line) =>
          line.includes('Instagram cover skipped: cover section not found')
        )
      ).toBe(true);
    } finally {
      console.log = originalLog;
    }
  });
});

const aiLabelPage = (opts: {
  advanced: boolean;
  label: boolean;
  toggle: boolean;
  initiallyOn: boolean;
  confirm?: boolean;
}) => {
  const logs: string[] = [];
  const clicks: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };
  let expanded = false;
  let checked = opts.initiallyOn;
  let confirmVisible = false;

  const toggleNode = {
    first() {
      return this;
    },
    or(other: unknown) {
      return other || this;
    },
    async waitFor() {
      if (!opts.toggle || !expanded) {
        throw new Error('toggle missing');
      }
    },
    async getAttribute(name: string) {
      if (name === 'aria-checked') {
        return checked ? 'true' : 'false';
      }
      return null;
    },
    async isChecked() {
      return checked;
    },
    async click() {
      clicks.push('toggle');
      checked = true;
      if (opts.confirm) {
        confirmVisible = true;
      }
    },
    async count() {
      return opts.toggle && expanded ? 1 : 0;
    },
    locator() {
      return this;
    },
  };

  const labelNode = {
    first() {
      return this;
    },
    or() {
      return this;
    },
    async isVisible() {
      return opts.label && expanded;
    },
    locator(selector: string) {
      if (selector.startsWith('xpath=ancestor')) {
        return {
          locator(inner: string) {
            if (
              inner.includes('checkbox') ||
              inner.includes('role="switch"') ||
              inner.includes("[role='switch']") ||
              inner.includes('[role="switch"]')
            ) {
              return toggleNode;
            }
            return {
              or(other: unknown) {
                return other || toggleNode;
              },
              first() {
                return toggleNode;
              },
            };
          },
          or(other: unknown) {
            return other || this;
          },
        };
      }
      return toggleNode;
    },
  };

  const advancedNode = {
    first() {
      return this;
    },
    or() {
      return this;
    },
    async isVisible() {
      return opts.advanced;
    },
    async click() {
      clicks.push('advanced');
      expanded = !expanded;
    },
  };

  const confirmNode = {
    first() {
      return this;
    },
    or() {
      return this;
    },
    async isVisible() {
      return confirmVisible;
    },
    async click() {
      clicks.push('confirm');
      confirmVisible = false;
    },
  };

  const page = {
    getByRole(role: string, nameOpts: { name: string | RegExp }) {
      const source =
        nameOpts.name instanceof RegExp
          ? nameOpts.name.source
          : String(nameOpts.name);
      if (role === 'button' && /advanced settings/i.test(source)) {
        return advancedNode;
      }
      if (role === 'button' && /OK|Continue|Got it/i.test(source)) {
        return confirmNode;
      }
      return {
        first() {
          return {
            async isVisible() {
              return false;
            },
          };
        },
        or() {
          return this.first();
        },
      };
    },
    getByText(text: string | RegExp) {
      const source = text instanceof RegExp ? text.source : text;
      if (/advanced settings/i.test(source)) {
        return advancedNode;
      }
      if (/AI label|Add AI label|Label as AI|AI info/i.test(source)) {
        return labelNode;
      }
      if (/OK|Continue|Got it/i.test(source)) {
        return confirmNode;
      }
      return {
        first() {
          return {
            async isVisible() {
              return false;
            },
          };
        },
        or() {
          return this.first();
        },
      };
    },
    locator(selector: string) {
      if (selector === '[role="dialog"]') {
        return {
          async count() {
            return 1;
          },
          nth() {
            return {
              async evaluate() {
                return '<div role="dialog">Advanced settings AI label</div>';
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
      };
    },
    async waitForTimeout() {
      return undefined;
    },
    async screenshot() {
      return undefined;
    },
    url: () => 'https://www.instagram.com/',
  };

  return {
    page,
    logs,
    clicks,
    get checked() {
      return checked;
    },
    restore() {
      console.log = originalLog;
    },
  };
};

describe('enableInstagramAiLabel', () => {
  it('turns the AI switch on when it was off', async () => {
    const harness = aiLabelPage({
      advanced: true,
      label: true,
      toggle: true,
      initiallyOn: false,
    });
    try {
      await expect(
        enableInstagramAiLabel(harness.page as never)
      ).resolves.toBe(true);
      expect(harness.clicks.filter((item) => item === 'toggle')).toHaveLength(
        1
      );
      expect(harness.checked).toBe(true);
      expect(
        harness.logs.some((line) => line.includes('Instagram AI label on'))
      ).toBe(true);
    } finally {
      harness.restore();
    }
  });

  it('does not click the switch when it is already on', async () => {
    const harness = aiLabelPage({
      advanced: true,
      label: true,
      toggle: true,
      initiallyOn: true,
    });
    try {
      await expect(
        enableInstagramAiLabel(harness.page as never)
      ).resolves.toBe(true);
      expect(harness.clicks).not.toContain('toggle');
      expect(
        harness.logs.some((line) => line.includes('Instagram AI label on'))
      ).toBe(true);
    } finally {
      harness.restore();
    }
  });

  it('confirms an OK dialog after turning the switch on', async () => {
    const harness = aiLabelPage({
      advanced: true,
      label: true,
      toggle: true,
      initiallyOn: false,
      confirm: true,
    });
    try {
      await expect(
        enableInstagramAiLabel(harness.page as never)
      ).resolves.toBe(true);
      expect(harness.clicks).toContain('confirm');
      expect(
        harness.logs.some((line) => line.includes('Instagram AI label on'))
      ).toBe(true);
    } finally {
      harness.restore();
    }
  });

  it('logs and dumps debug when the AI control is missing', async () => {
    const harness = aiLabelPage({
      advanced: true,
      label: false,
      toggle: false,
      initiallyOn: false,
    });
    try {
      await expect(
        enableInstagramAiLabel(harness.page as never)
      ).resolves.toBe(false);
      expect(
        harness.logs.some((line) =>
          line.includes('Instagram AI label not found')
        )
      ).toBe(true);
      expect(
        harness.logs.some((line) => line.includes('Instagram composer debug'))
      ).toBe(true);
    } finally {
      harness.restore();
    }
  });
});
