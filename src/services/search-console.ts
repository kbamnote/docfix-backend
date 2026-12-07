import { z } from 'zod';
import { searchDay, searchPage, searchProperty, type SearchRow } from '../domain/search-performance.js';
import { AppError } from './core.js';

const pageSize = 1_000;
const rowLimit = 10_000;
const propertyResult = z.object({
  siteUrl: z.string(),
  permissionLevel: z.enum(['siteOwner', 'siteFullUser', 'siteRestrictedUser']),
});
const tokenResult = z.object({ access_token: z.string().regex(/^[A-Za-z0-9._~+/-]{1,4096}={0,2}$/) });
const count = z.number().int().min(0).max(9_999_999_999);
const analyticsResult = z.object({
  rows: z.array(z.object({
    keys: z.tuple([z.string(), z.string(), z.string()]),
    clicks: count,
    impressions: count,
    position: z.number().min(1).max(99_999.9999),
  })).max(pageSize).optional(),
});

export function searchConsoleConfig(env = process.env) {
  const clientId = env.GSC_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.GSC_OAUTH_CLIENT_SECRET?.trim();
  const refreshToken = env.GSC_OAUTH_REFRESH_TOKEN?.trim();
  const value = env.GSC_PROPERTY?.trim();
  if (!clientId || !clientSecret || !refreshToken || !value || value.length > 255) return null;
  try {
    return { clientId, clientSecret, refreshToken, property: searchProperty(value) };
  } catch {
    return null;
  }
}

function invalidResponse() {
  return new AppError(502, 'search_console_response', 'Google Search Console returned an unexpected response.');
}

async function googleJson(send: typeof fetch, url: string, init: RequestInit) {
  let response: Response;
  try {
    response = await send(url, { ...init, redirect: 'error' });
  } catch {
    throw new AppError(502, 'search_console_connection', 'Could not reach Google Search Console. Try again later.');
  }
  if (response.status === 429) throw new AppError(503, 'search_console_quota', 'Google limited the request. Try again later.');
  if ([400, 401, 403, 404].includes(response.status)) {
    throw new AppError(502, 'search_console_access', 'Google rejected the request. Check the OAuth credentials and property access.');
  }
  if (!response.ok) throw invalidResponse();
  try { return await response.json() as unknown; } catch { throw invalidResponse(); }
}

export async function readSearchConsole(
  config: NonNullable<ReturnType<typeof searchConsoleConfig>>, start: string, end: string, send = fetch,
) {
  const signal = AbortSignal.timeout(25_000);
  const token = tokenResult.safeParse(await googleJson(send, 'https://oauth2.googleapis.com/token', {
    method: 'POST', signal,
    body: new URLSearchParams({
      client_id: config.clientId, client_secret: config.clientSecret,
      refresh_token: config.refreshToken, grant_type: 'refresh_token',
    }),
  }));
  if (!token.success) throw invalidResponse();

  const site = 'https://www.googleapis.com/webmasters/v3/sites/' + encodeURIComponent(config.property);
  const headers = { authorization: 'Bearer ' + token.data.access_token };
  const grant = propertyResult.safeParse(await googleJson(send, site, { headers, signal }));
  if (!grant.success || grant.data.siteUrl !== config.property) {
    throw new AppError(502, 'search_console_property', 'Google did not confirm access to the configured property.');
  }

  const rows: SearchRow[] = [];
  const keys = new Set<string>();
  let skipped = 0;
  for (let startRow = 0; startRow <= rowLimit; startRow += pageSize) {
    const result = analyticsResult.safeParse(await googleJson(send, site + '/searchAnalytics/query', {
      method: 'POST', signal, headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        startDate: start, endDate: end, dimensions: ['date', 'query', 'page'], type: 'web',
        dataState: 'final', aggregationType: 'byPage', rowLimit: pageSize, startRow,
      }),
    }));
    if (!result.success) throw invalidResponse();
    const batch = result.data.rows ?? [];
    if (startRow + batch.length > rowLimit) {
      throw new AppError(422, 'search_console_range_too_large', 'Google returned over 10,000 rows. Import shorter date ranges.');
    }
    for (const record of batch) {
      const [date, query, rawPage] = record.keys;
      try { searchDay(date); } catch { throw invalidResponse(); }
      if (date < start || date > end || record.clicks > record.impressions) throw invalidResponse();
      const page = searchPage(config.property, rawPage);
      if (!page || !query.trim() || query.length > 255 || /[\x00-\x1f\x7f]/.test(query)) {
        skipped++;
        continue;
      }
      const key = JSON.stringify([date, query, page]);
      if (keys.has(key)) throw invalidResponse();
      keys.add(key);
      rows.push({ date, query, page, clicks: record.clicks, impressions: record.impressions, position: record.position });
    }
    if (batch.length < pageSize) break;
  }
  return { rows, skipped };
}
