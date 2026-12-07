import { createHash } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { AppError } from './core.js';

export const youtubeChannelId = /^UC[A-Za-z0-9_-]{22}$/;
export const youtubeAssetName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\.mp4$/;
export const youtubeVisibility = ['private', 'unlisted', 'public'] as const;
export type YoutubeVisibility = typeof youtubeVisibility[number];
const maxBytes = 32 * 1024 * 1024;

export function youtubeConfig() {
  const clientId = process.env.YOUTUBE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.YOUTUBE_OAUTH_CLIENT_SECRET;
  const directory = process.env.YOUTUBE_UPLOAD_DIRECTORY;
  return clientId && clientSecret && directory && isAbsolute(directory) ? { clientId, clientSecret, directory } : null;
}

export async function readYoutubeAsset(directory: string, name: string) {
  if (!youtubeAssetName.test(name)) throw new AppError(400, 'invalid_youtube_asset', 'Choose a staged MP4 filename.');
  try {
    const root = await realpath(directory);
    const path = await realpath(resolve(root, name));
    const local = relative(root, path);
    if (local !== name || local.includes(sep)) throw new Error();
    const file = await open(path, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < 16 || stat.size > maxBytes) throw new Error();
      const bytes = new Uint8Array(stat.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const result = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!result.bytesRead) break;
        offset += result.bytesRead;
      }
      if (offset !== stat.size || String.fromCharCode(...bytes.subarray(4, 8)) !== 'ftyp') throw new Error();
      const data = bytes.subarray(0, offset);
      return { data, size: offset, sha256: createHash('sha256').update(data).digest('hex') };
    } finally { await file.close(); }
  } catch {
    throw new AppError(400, 'invalid_youtube_asset', 'Stage an MP4 file of up to 32 MiB in the configured publishing directory.');
  }
}

type UploadResult = {
  state: 'uploaded' | 'retryable' | 'failed' | 'uncertain';
  outcome: string;
  video?: string;
  actualVisibility?: YoutubeVisibility;
};
const apiBase = 'https://www.googleapis.com';
const uploadPath = '/upload/youtube/v3/videos';
const fail = (outcome: string): UploadResult => ({ state: 'failed', outcome });
const retry = (outcome: string): UploadResult => ({ state: 'retryable', outcome });
const uncertain: UploadResult = { state: 'uncertain', outcome: 'upload_unconfirmed' };
const tempFailure = (status: number) => status === 429 || status >= 500;

export async function uploadYoutube(input: {
  clientId: string; clientSecret: string; refreshToken: string; channel: string; title: string;
  description: string; visibility: YoutubeVisibility; kids: boolean; data: Uint8Array<ArrayBufferLike>;
}, send: typeof fetch): Promise<UploadResult> {
  let uploadingVideo = false;
  try {
    const oauth = await send('https://oauth2.googleapis.com/token', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: input.clientId,
        client_secret: input.clientSecret, refresh_token: input.refreshToken }),
    });
    if (!oauth.ok) return tempFailure(oauth.status) ? retry('oauth_unavailable') : fail('oauth_rejected');
    const { access_token: token } = await oauth.json() as { access_token?: unknown };
    if (typeof token !== 'string' || !/^[A-Za-z0-9._~-]{12,4096}$/.test(token)) return fail('invalid_access_token');
    const authorization = 'Bearer ' + token;
    const channels = await send(apiBase + '/youtube/v3/channels?part=id&mine=true', {
      headers: { authorization }, redirect: 'error', signal: AbortSignal.timeout(6000),
    });
    if (!channels.ok) return tempFailure(channels.status) ? retry('channel_lookup_unavailable') : fail('channel_access_rejected');
    const channelData = await channels.json() as { items?: unknown };
    if (!Array.isArray(channelData.items) || !channelData.items.some((item) => item?.id === input.channel)) return fail('channel_mismatch');

    const session = await send(apiBase + uploadPath + '?uploadType=resumable&part=snippet,status', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
      headers: { authorization, 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': 'video/mp4',
        'x-upload-content-length': String(input.data.byteLength) },
      body: JSON.stringify({ snippet: { title: input.title, description: input.description, categoryId: '27' },
        status: { privacyStatus: input.visibility, selfDeclaredMadeForKids: input.kids, embeddable: true } }),
    });
    if (!session.ok) return tempFailure(session.status) ? retry('upload_session_unavailable') : fail('upload_session_rejected');
    const location = new URL(session.headers.get('location') ?? '', apiBase);
    if (location.origin !== apiBase || location.pathname !== uploadPath || location.username || location.password ||
        !(location.searchParams.get('upload_id'))) return fail('invalid_upload_session');

    uploadingVideo = true;
    const data = input.data as Uint8Array<ArrayBuffer>;
    const upload = await send(location.href, {
      method: 'PUT', redirect: 'manual', signal: AbortSignal.timeout(90_000),
      headers: { authorization, 'content-type': 'video/mp4', 'content-length': String(data.byteLength) }, body: data,
    });
    if (!upload.ok) return uncertain;
    const response = await upload.json() as { id?: unknown; snippet?: { channelId?: string }; status?: { privacyStatus?: unknown } };
    if (typeof response.id !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(response.id) ||
        response.snippet?.channelId !== input.channel) return uncertain;
    const privacy = response.status?.privacyStatus;
    const actualVisibility = youtubeVisibility.find((value) => value === privacy);
    return { state: 'uploaded', outcome: 'provider_accepted', video: response.id, actualVisibility };
  } catch {
    return uploadingVideo ? uncertain : retry('provider_unavailable_before_upload');
  }
}
