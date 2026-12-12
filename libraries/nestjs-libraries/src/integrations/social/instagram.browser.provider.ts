import { createWriteStream, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomBytes } from 'crypto';
import { pipeline } from 'stream/promises';
import { Integration } from '@prisma/client';
import dayjs from 'dayjs';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { makeSecureId } from '@gitroom/nestjs-libraries/services/make.secure.id';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import { setHeartbeatDetails } from '@gitroom/nestjs-libraries/temporal/temporal.heartbeat';
import {
  BadBody,
  Disconnect,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import {
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  INSTAGRAM_SESSION_EXPIRED,
  InstagramSession,
  instagramAiLabelEnabled,
  parseInstagramSession,
} from '@gitroom/nestjs-libraries/integrations/social/instagram.browser.session';
import {
  publishInstagramBrowserPost,
  removeTemporaryFiles,
  verifyInstagramBrowserSession,
} from '@gitroom/nestjs-libraries/integrations/social/instagram.browser.publish';

const IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp'];
const VIDEO_EXTENSIONS = ['mp4', 'mov', 'm4v'];

const extensionOf = (path: string) => {
  const clean = path.split('?')[0].split('#')[0].toLowerCase();
  const match = clean.match(/\.([a-z0-9]+)$/);
  return match?.[1] || '';
};

const isVideo = (path: string) => VIDEO_EXTENSIONS.includes(extensionOf(path));

@Rules(
  'Instagram (No API) publishes with the connected browser session. The post needs at least one image or video and no more than 10. One video is published as a Reel. Several images, or images mixed with video, are published as a carousel. The caption can be up to 2200 characters. Stories, collaborators and trial reels are not available on this channel.'
)
export class InstagramBrowserProvider
  extends SocialAbstract
  implements SocialProvider
{
  identifier = 'instagram-browser';
  name = 'Instagram\n(No API / Browser)';
  toolTip =
    'Posts with a logged-in Instagram browser session. No Meta app or Facebook Page.';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'normal' as const;
  // One Chromium per process; the shared Instagram queue does not cap this.
  override maxConcurrentJob = 1;

  maxLength() {
    return 2200;
  }

  override async checkValidity(
    [firstPost]: Array<ValidityMedia[]>
  ): Promise<string | true> {
    if (!firstPost?.length) {
      return 'Should have at least one media';
    }
    if (firstPost.length > 10) {
      return 'Instagram carousel only supports up to 10 media attachments';
    }
    const unsupported = firstPost.find((item) => {
      const extension = extensionOf(item?.path || '');
      return (
        !IMAGE_EXTENSIONS.includes(extension) &&
        !VIDEO_EXTENSIONS.includes(extension)
      );
    });
    if (unsupported) {
      return 'Instagram (No API) accepts JPG, PNG, WEBP, MP4, or MOV';
    }
    if (firstPost.some((item) => (item?.alt?.length ?? 0) > 1000)) {
      return 'Instagram alt text can be up to 1000 characters';
    }
    return true;
  }

  async customFields() {
    return [
      {
        key: 'session',
        label: 'Instagram session',
        validation: `/^[\\s\\S]{20,200000}$/`,
        type: 'textarea' as const,
        hint: 'Paste JSON with sessionid, csrftoken and ds_user_id from a logged-in browser (DevTools → Application → Cookies → instagram.com). A Cookie-Editor export or Playwright storage state also works. Setup: docs/instagram-browser.md',
      },
    ];
  }

  async generateAuthUrl() {
    const state = makeSecureId(16);
    return {
      url: state,
      codeVerifier: makeSecureId(10),
      state,
    };
  }

  async refreshToken(): Promise<AuthTokenDetails> {
    return {
      refreshToken: '',
      expiresIn: 0,
      accessToken: '',
      id: '',
      name: '',
      picture: '',
      username: '',
    };
  }

  private loadAccount(session: InstagramSession) {
    return verifyInstagramBrowserSession(session);
  }

  async authenticate(params: { code: string; codeVerifier: string; refresh?: string }) {
    try {
      const body = JSON.parse(Buffer.from(params.code, 'base64').toString()) as {
        session?: string;
      };
      const parsed = parseInstagramSession(body.session || '');
      if ('error' in parsed) {
        return parsed.error;
      }
      const account = await this.loadAccount(parsed.session);
      if (typeof account === 'string') {
        return account;
      }
      return {
        id: account.id,
        name: account.name,
        username: account.username,
        picture: account.picture,
        // Column encryption wraps this again. The cookie jar also stays in
        // customInstanceDetails, which the connect route encrypts.
        accessToken: AuthService.fixedEncryption(JSON.stringify(parsed.session)),
        refreshToken: '',
        expiresIn: dayjs().add(100, 'year').unix() - dayjs().unix(),
      };
    } catch (err) {
      console.log('Instagram browser connect failed');
      return 'Invalid Instagram session';
    }
  }

  private readSession(integration: Integration): InstagramSession {
    const details = integration.customInstanceDetails;
    if (details) {
      try {
        const body = JSON.parse(AuthService.fixedDecryption(details)) as {
          session?: string;
        };
        const parsed = parseInstagramSession(body.session || '');
        if ('session' in parsed) {
          return parsed.session;
        }
      } catch (err) {
        // The access token keeps a normalized copy of the same session.
      }
    }
    try {
      const parsed = parseInstagramSession(
        AuthService.fixedDecryption(integration.token)
      );
      if ('session' in parsed) {
        return parsed.session;
      }
    } catch (err) {
      // Missing or unreadable session.
    }
    throw new Disconnect(
      this.identifier,
      '{}',
      '{}',
      INSTAGRAM_SESSION_EXPIRED
    );
  }

  private async materialize(path: string, temporary: string[]) {
    if (path.startsWith('http://') || path.startsWith('https://')) {
      const extension = extensionOf(path) || 'bin';
      const file = join(
        tmpdir(),
        `postiz-ig-${randomBytes(8).toString('hex')}.${extension}`
      );
      temporary.push(file);
      setHeartbeatDetails(`instagram-browser: download ${extension}`);
      const stream = await this.mediaStream(path, this.identifier);
      await pipeline(stream, createWriteStream(file));
      return file;
    }
    if (path && existsSync(path)) {
      return path;
    }
    return this.localMediaPath(path, this.identifier);
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [post] = postDetails;
    const media = post?.media || [];
    if (!media.length) {
      throw new BadBody(
        this.identifier,
        '{}',
        '{}',
        'Should have at least one media'
      );
    }
    const session = this.readSession(integration);
    const temporary: string[] = [];
    try {
      const files: string[] = [];
      for (const item of media) {
        files.push(await this.materialize(item.path, temporary));
      }
      const video = media.some((item) => isVideo(item.path));
      let coverPath: string | undefined;
      if (video) {
        const coverSource =
          media.find((item) => isVideo(item.path) && item.thumbnail)?.thumbnail ||
          media.find((item) => item.thumbnail)?.thumbnail;
        if (coverSource) {
          try {
            coverPath = await this.materialize(coverSource, temporary);
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            console.log(
              `Instagram cover skipped: ${reason
                .replace(/sessionid=[^;\s]+/gi, 'sessionid=[redacted]')
                .slice(0, 200)}`
            );
          }
        }
      }
      const published = await publishInstagramBrowserPost({
        session,
        caption: (post.message || '').slice(0, 2200),
        files,
        video,
        username: integration.profile || '',
        coverPath,
        aiLabel: instagramAiLabelEnabled(
          post.settings as { aiLabel?: boolean } | undefined
        ),
      });
      return [
        {
          id: post.id,
          postId: published.postId,
          releaseURL: published.releaseURL,
          status: 'success',
        },
      ];
    } finally {
      removeTemporaryFiles(temporary);
    }
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    throw new BadBody(
      this.identifier,
      '{}',
      '{}',
      'Instagram (No API) does not publish comments. Put the text in the main post caption.'
    );
  }
};
