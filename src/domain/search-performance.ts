import { AppError } from '../services/core.js';

export const SEARCH_SOURCES = ['imported', 'verified'] as const;
export type SearchSource = (typeof SEARCH_SOURCES)[number];
export type SearchRow = { date: string; query: string; page: string; clicks: number; impressions: number; position: number };
const HEADERS = ['date', 'query', 'page', 'clicks', 'impressions', 'position'];
const MAX_ROWS = 2_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function searchDay(value: string) {
  const date = new Date(value);
  if (!ISO_DAY.test(value) || !Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== value || value < '2000-01-01') {
    throw new AppError(400, 'invalid_search_date', 'Use a valid search date in YYYY-MM-DD format.');
  }
  return value;
}

function webUrl(value: string) {
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.hash && !url.search && !url.port) return url;
  } catch {
    // Return the same validation result for malformed URLs.
  }
  return null;
}

export function searchProperty(value: string) {
  const name = value.trim();
  if (name.startsWith('sc-domain:')) {
    const domain = name.slice('sc-domain:'.length).toLowerCase();
    if (/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) return 'sc-domain:' + domain;
  } else {
    const url = webUrl(name);
    if (url && url.pathname.endsWith('/')) return url.href;
  }
  throw new AppError(400, 'invalid_search_property', 'Enter a Search Console property as sc-domain:example.com or a URL prefix ending in /.');
}

export function searchPage(property: string, value: string) {
  const url = webUrl(value);
  if (!url || url.href.length > 1024) return null;
  if (!property.startsWith('sc-domain:')) return url.href.startsWith(property) ? url.href : null;
  const domain = property.slice('sc-domain:'.length);
  return url.hostname === domain || url.hostname.endsWith('.' + domain) ? url.href : null;
}

function invalidCsv(message: string) {
  return new AppError(400, 'invalid_search_csv', message);
}

function csvRecords(csv: string) {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let state: 'plain' | 'quoted' | 'closed' = 'plain';
  function appendField() {
    record.push(field);
    field = '';
    state = 'plain';
  }
  function appendRow() {
    appendField();
    if (record.length !== 1 || record[0] !== '') records.push(record);
    record = [];
    if (records.length > MAX_ROWS + 1) throw invalidCsv('Import at most 2,000 rows per CSV.');
  }
  const input = csv.replace(/^\uFEFF/, '');
  for (let i = 0; i < input.length; i++) {
    const char = input[i]!;
    if (state === 'quoted') {
      if (char !== '"') field += char;
      else if (input[i + 1] === '"') { field += '"'; i++; }
      else state = 'closed';
    } else if (char === ',') appendField();
    else if (char === '\r' || char === '\n') {
      if (char === '\r' && input[i + 1] === '\n') i++;
      appendRow();
    } else if (state === 'closed') throw invalidCsv('A quoted field must end before a comma or line break.');
    else if (char === '"') {
      if (field) throw invalidCsv('Enclose fields containing quotes in double quotes.');
      state = 'quoted';
    } else field += char;
  }
  if (state === 'quoted') throw invalidCsv('Close all quoted CSV fields.');
  appendRow();
  return records;
}

export function parseSearchCsv(property: string, csv: string): SearchRow[] {
  const [header, ...records] = csvRecords(csv);
  if (header?.length !== HEADERS.length || HEADERS.some((column, index) => header[index]?.trim().toLowerCase() !== column)) {
    throw invalidCsv('Use the header Date,Query,Page,Clicks,Impressions,Position.');
  }
  if (!records.length) throw invalidCsv('Add at least one search performance row.');
  const keys = new Set<string>();
  return records.map((record, index) => {
    const [day, query, page, clicks, impressions, position] = record.map((field) => field.trim());
    const error = invalidCsv('Invalid or duplicate search data in record ' + (index + 2) + '.');
    if (record.length !== HEADERS.length || !day || !query || !page || !clicks || !impressions || !position) throw error;
    const date = searchDay(day);
    const safePage = searchPage(property, page);
    if (!safePage || query.length > 255 || /[\x00-\x1f\x7f]/.test(query)) throw error;
    if (!/^\d{1,10}$/.test(clicks) || !/^\d{1,10}$/.test(impressions) || !/^\d{1,5}(?:\.\d{1,4})?$/.test(position)) throw error;
    const counts = { clicks: Number(clicks), impressions: Number(impressions), position: Number(position) };
    if (counts.clicks > counts.impressions || counts.position < 1) throw error;
    const key = JSON.stringify([date, query, safePage]);
    if (keys.has(key)) throw error;
    keys.add(key);
    return { date, query, page: safePage, ...counts };
  });
}
