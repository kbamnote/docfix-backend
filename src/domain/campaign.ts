/** Campaign URL builder. Values are slugged so links survive copy-paste into WhatsApp, print, etc. */
export interface UrlParts {
  baseUrl: string;
  path?: string;
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;
  utm_content?: string;
  utm_term?: string;
  partner?: string;
  affiliate?: string;
  ref?: string;
}

export const slug = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);

export function buildCampaignUrl(p: UrlParts): string {
  const u = new URL(p.path ?? '/', p.baseUrl);
  const set = (k: string, v?: string, raw = false) => { if (v) u.searchParams.set(k, raw ? v : slug(v)); };
  set('utm_source', p.utm_source);
  set('utm_medium', p.utm_medium);
  set('utm_campaign', p.utm_campaign);
  set('utm_content', p.utm_content);
  set('utm_term', p.utm_term);
  // Promoter codes are uppercase; the website's attribution capture accepts [A-Za-z0-9_-.].
  if (p.partner) set('partner', p.partner.toUpperCase(), true);
  if (p.affiliate) set('partner', p.affiliate.toUpperCase(), true);
  if (p.ref) set('ref', p.ref.toUpperCase(), true);
  return u.toString();
}

/** Short QR target for printed material: /r/CODE (smaller QR = more reliable scans). */
export const qrTarget = (baseUrl: string, code: string) => new URL(`/r/${code.toUpperCase()}`, baseUrl).toString();
