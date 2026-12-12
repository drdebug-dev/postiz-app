import { readFileSync, rmSync } from 'fs';

import { openComposer, saveComposerDebug } from './instagram.browser.publish';

type Phase = {
  file: 'immediate' | 'after-post' | 'never';
  menu: boolean;
  select: boolean;
};

const harness = (phase: Phase) => {
  const clicks: string[] = [];
  const roles: Array<{ role: string; source: string }> = [];
  const selectors: string[] = [];
  let chosen: string[] | undefined;

  const chain = (label: string) => {
    const node: {
      or: (other: unknown) => typeof node;
      first: () => typeof node;
      filter: () => typeof node;
      click: () => Promise<void>;
      waitFor: (opts?: { timeout?: number }) => Promise<void>;
      isVisible: () => Promise<boolean>;
      setInputFiles: (files: string[]) => Promise<void>;
    } = {
      or() {
        return node;
      },
      first() {
        return node;
      },
      filter() {
        return node;
      },
      async click() {
        clicks.push(label);
      },
      async waitFor() {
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
        if (label === 'post' || label === 'post-span') {
          if (!phase.menu) {
            throw new Error('menu missing');
          }
        }
      },
      async isVisible() {
        return label === 'select' && phase.select;
      },
      async setInputFiles() {
        return undefined;
      },
    };
    return node;
  };

  const page = {
    getByRole(role: string, opts: { name: RegExp | string }) {
      const source = opts.name instanceof RegExp ? opts.name.source : String(opts.name);
      roles.push({ role, source });
      if (/new post|create/i.test(source)) {
        return chain('trigger');
      }
      if (source === '^post$') {
        return chain('post');
      }
      if (/select from computer/i.test(source)) {
        return chain('select');
      }
      return chain('other');
    },
    locator(selector: string) {
      selectors.push(selector);
      if (selector.includes('input[type="file"]')) {
        return chain('file');
      }
      if (selector.includes('aria-label')) {
        return chain('aria');
      }
      if (selector.includes('span')) {
        return chain('post-span');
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
    chosen: () => chosen,
    selectors,
  };
};

describe('openComposer', () => {
  it('matches New post and Create, case-insensitive', async () => {
    const { page, roles, clicks, selectors } = harness({
      file: 'immediate',
      menu: true,
      select: false,
    });
    const input = await openComposer(page as never);
    await input.setInputFiles(['/tmp/photo.jpg']);
    const trigger = roles.find((item) => item.role === 'link');
    expect(trigger?.source).toBe('^(?:new post|create)$');
    expect(roles.some((item) => item.role === 'button' && item.source === trigger?.source)).toBe(
      true
    );
    expect(roles.some((item) => item.role === 'menuitem' && item.source === '^post$')).toBe(
      true
    );
    expect(selectors).toContain(
      '[aria-label="New post" i], [aria-label="Create" i]'
    );
    expect(selectors).toContain('[role="menu"] span, [role="dialog"] span');
    expect(clicks).toEqual(['trigger']);
  });

  it('clicks the Post submenu item when the file input is not attached yet', async () => {
    const { page, clicks } = harness({
      file: 'after-post',
      menu: true,
      select: false,
    });
    const input = await openComposer(page as never);
    await input.setInputFiles(['/tmp/photo.jpg']);
    expect(clicks[0]).toBe('trigger');
    expect(clicks).toContain('post');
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
