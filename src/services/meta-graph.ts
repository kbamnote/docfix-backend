export type MetaPlatform = 'facebook' | 'instagram';
export type MetaOutcome = {
  status: 'waiting' | 'retryable' | 'published' | 'failed' | 'uncertain' | 'blocked';
  code: string;
  container?: string;
  remoteId?: string;
  permalink?: string;
  retrySeconds?: number;
};

const throttlingCodes = new Set([4, 17, 32, 613, 80001, 80002]);
const numericId = (value: unknown): value is string => typeof value === 'string' && /^[0-9]{1,32}$/.test(value);

async function graph(token: string, path: string, send: typeof fetch, form?: Record<string, string>) {
  try {
    const result = await send('https://graph.facebook.com/v27.0/' + path, {
      method: form ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + token },
      body: form ? new URLSearchParams(form) : undefined, redirect: 'error',
      signal: AbortSignal.timeout(6000),
    });
    const data = await result.json();
    if (result.ok && data && typeof data === 'object' && !data.error) return { data };
    if (result.status >= 400 && result.status < 500 && Number.isInteger(data?.error?.code) &&
        (result.status === 429 || throttlingCodes.has(data.error.code))) {
      const retryAfter = result.headers.get('retry-after');
      const delay = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter)
        : retryAfter ? Math.ceil((Date.parse(retryAfter) - Date.now()) / 1000) : NaN;
      return { delay: Number.isSafeInteger(delay) && delay >= 1 && delay <= 2147483647 ? delay : 60 };
    }
    if (result.status >= 400 && result.status < 500 && Number.isInteger(data?.error?.code)) return { rejected: true };
  } catch { /* Provider errors can contain credentials and request details. */ }
  return {};
}

function permalink(value: unknown, platform: MetaPlatform) {
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    const hosts = platform === 'instagram' ? ['www.instagram.com', 'instagram.com'] : ['www.facebook.com', 'facebook.com'];
    const nativePost = platform === 'instagram' ? /^\/(p|reel)\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname)
      : /^\/[a-zA-Z0-9.]+\/posts\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname) ||
        (['/permalink.php', '/story.php'].includes(url.pathname) && !!url.searchParams.get('story_fbid') && !!url.searchParams.get('id'));
    if (url.protocol === 'https:' && hosts.includes(url.host) && nativePost && !url.username && !url.password) return url.href;
  } catch { /* Leave unverified URLs out of delivery history. */ }
}

export async function deliverMeta(input: {
  platform: MetaPlatform; account: string; token: string; text: string; image: string | null;
  container: string | null; attempts: number;
}, send: typeof fetch): Promise<MetaOutcome> {
  const { platform, account, token, text, image, attempts } = input;
  const container = input.container ?? undefined;
  const retry = (delay: number, code: string): MetaOutcome => attempts < 12
    ? { status: 'retryable', code, container, retrySeconds: delay }
    : { status: 'failed', code: 'attempts_exhausted', container };

  if (platform === 'instagram' && !container) {
    const result = await graph(token, account + '/media', send, { image_url: image!, caption: text });
    if (numericId(result.data?.id)) {
      if (attempts >= 12) return { status: 'failed', code: 'attempts_exhausted', container: result.data.id };
      return { status: 'waiting', code: 'container_created', container: result.data.id, retrySeconds: 60 };
    }
    if (result.delay) return retry(result.delay, 'rate_limited');
    return { status: 'failed', code: result.rejected ? 'container_rejected' : 'container_unconfirmed' };
  }

  if (container) {
    const state = await graph(token, container + '?fields=status_code', send);
    if (state.data?.status_code === 'IN_PROGRESS' || state.delay || (!state.rejected && !state.data)) {
      return attempts < 6 ? retry(Math.max(60, state.delay ?? 60), 'container_not_ready')
        : { status: 'failed', code: 'container_not_ready', container };
    }
    if (state.data?.status_code !== 'FINISHED') return { status: 'failed', code: 'container_unavailable', container };
  }
  const result = await graph(token, account + (platform === 'facebook' ? '/feed' : '/media_publish'), send,
    platform === 'facebook' ? { message: text } : { creation_id: container! });
  const id = result.data?.id;
  const identified = platform === 'instagram' ? numericId(id)
    : typeof id === 'string' && /^[0-9]{1,32}_[0-9]{1,32}$/.test(id) && id.startsWith(account + '_');
  if (identified) {
    const published = await graph(token, id + '?fields=' + (platform === 'facebook' ? 'permalink_url' : 'permalink'), send);
    const link = permalink(platform === 'facebook' ? published.data?.permalink_url : published.data?.permalink, platform);
    return { status: 'published', code: 'accepted', remoteId: id, permalink: link, container };
  }
  if (result.delay) return retry(result.delay, 'rate_limited');
  return { status: result.rejected ? 'failed' : 'uncertain', code: result.rejected ? 'provider_rejected' : 'delivery_unconfirmed', container };
}
