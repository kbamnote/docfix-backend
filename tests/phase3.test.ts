import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../src/db/pool.js';
import { base32Encode, currentStep, seal, totpAt, unseal, verifyTotp } from '../src/domain/totp.js';
import { costMillipaise, withinBudget } from '../src/domain/aiCost.js';
import { checkClaims } from '../src/domain/claimCheck.js';
import { FACTS, buildPrompt } from '../src/services/content.js';
import { freshDb, makeApp, makeUser } from './helpers.js';

process.env.MFA_ENC_KEY = randomBytes(32).toString('base64');
process.env.TEST_ANTHROPIC_KEY = 'sk-ant-test-not-real';
process.env.TEST_OPENAI_KEY = 'sk-test-not-real';

let db: Db, app: FastifyInstance, drop: () => Promise<void>;
// Fake provider HTTP layer: records requests and returns realistic payloads in each provider's format.
const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
let mode: 'ok' | 'anthropic_fails' | 'bad_json' | 'false_claims' = 'ok';
const reply = (text: string) => JSON.stringify({ title: 'Resize photo to 20 KB in seconds', body: text, hashtags: ['#docfix', 'examform'] });
const fakeFetch = (async (url: string, init: { headers: Record<string, string>; body: string }) => {
  calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
  const text = mode === 'bad_json' ? 'Sure! Here is your caption: resize your photo.'
    : mode === 'false_claims' ? reply('Guaranteed acceptance in SSC! 10 lakh+ users love it. Also try our background remover. Download the app on Play Store.')
    : reply('Open DocFix AI in your browser, pick your photo, and download a JPG under 20 KB. Files never leave your phone.');
  if (url.includes('anthropic')) {
    if (mode === 'anthropic_fails') return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 529 });
    return new Response(JSON.stringify({ content: [{ type: 'text', text }], usage: { input_tokens: 1200, output_tokens: 300 } }), { status: 200 });
  }
  return new Response(JSON.stringify({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 1000, completion_tokens: 250 } }), { status: 200 });
}) as unknown as typeof fetch;

beforeAll(async () => {
  ({ db, drop } = await freshDb());
  app = await makeApp(db, { aiFetch: fakeFetch });
  // Test providers: realistic integer prices (paise per million tokens). Real prices must be entered by the admin.
  await db.query(`UPDATE ai_providers SET enabled = false`);
  await db.query(`INSERT INTO ai_providers(id, kind, model, api_key_env, input_paise_per_mtok, output_paise_per_mtok, priority, enabled, daily_budget_minor, monthly_budget_minor) VALUES
    ('t-anthropic','anthropic','test-model','TEST_ANTHROPIC_KEY', 8000, 40000, 1, true, 1000, 10000),
    ('t-openai','openai','test-model','TEST_OPENAI_KEY', 6000, 24000, 2, true, 1000, 10000),
    ('t-nokey','anthropic','test-model','UNSET_KEY_VAR', 1, 1, 0, true, 1000, 10000)`);
});
afterAll(async () => { await app.close(); await drop(); });

describe('TOTP (RFC 6238) and secret sealing', () => {
  const rfcSecret = base32Encode(Buffer.from('12345678901234567890'));
  it('matches the RFC 6238 SHA-1 test vectors (last 6 digits)', () => {
    expect(totpAt(rfcSecret, Math.floor(59 / 30))).toBe('287082');
    expect(totpAt(rfcSecret, Math.floor(1111111109 / 30))).toBe('081804');
    expect(totpAt(rfcSecret, Math.floor(1234567890 / 30))).toBe('005924');
  });
  it('accepts ±1 step and blocks replays', () => {
    const now = 1_800_000_000_000;
    const code = totpAt(rfcSecret, currentStep(now) - 1);
    const step = verifyTotp(rfcSecret, code, now);
    expect(step).toBe(currentStep(now) - 1);
    expect(verifyTotp(rfcSecret, code, now, step)).toBeNull();
    expect(verifyTotp(rfcSecret, totpAt(rfcSecret, currentStep(now) - 3), now)).toBeNull();
  });
  it('seals secrets with authenticated encryption', () => {
    const s = seal('JBSWY3DPEHPK3PXP');
    expect(s).not.toContain('JBSWY3DP');
    expect(unseal(s)).toBe('JBSWY3DPEHPK3PXP');
    const parts = s.split('.'); parts[3] = Buffer.from('tampered').toString('base64');
    expect(() => unseal(parts.join('.'))).toThrow();
  });
});

describe('two-factor sign-in and step-up for sensitive actions', () => {
  it('enrol → login requires code → sensitive admin actions need a 2FA session', async () => {
    const email = `owner-${Date.now()}@example.com`;
    const su = (await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email, password: 'long enough pw 123' } })).json();
    await db.query(`INSERT INTO user_roles(user_id, role) VALUES ($1,'super_admin')`, [su.user_id]);
    const h = { authorization: `Bearer ${su.access_token}` };
    const setup = (await app.inject({ method: 'POST', url: '/v1/me/mfa/setup', headers: h })).json();
    expect(setup.otpauth_url).toMatch(/^otpauth:\/\/totp\/DocFix%20AI:/);
    const stored = (await db.query('SELECT totp_secret_enc FROM password_credentials WHERE user_id = $1', [su.user_id])).rows[0].totp_secret_enc;
    expect(stored).not.toContain(setup.secret);
    expect((await app.inject({ method: 'POST', url: '/v1/me/mfa/confirm', headers: h, payload: { code: '000000' } })).json().error).toBe('bad_code');
    expect((await app.inject({ method: 'POST', url: '/v1/me/mfa/confirm', headers: h, payload: { code: totpAt(setup.secret, currentStep()) } })).statusCode).toBe(200);

    const login = (totp?: string) => app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: 'long enough pw 123', ...(totp ? { totp } : {}) } });
    expect((await login()).json().error).toBe('mfa_required');
    expect((await login('123456')).json().error).toMatch(/bad_mfa_code/);
    // Next step's code (not yet used) → accepted; reusing the same code → replay rejected.
    const code = totpAt(setup.secret, currentStep() + 1);
    const ok = (await login(code)).json();
    expect(ok.mfa).toBe(true);
    expect((await login(code)).json().error).toBe('bad_mfa_code');

    process.env.MFA_ENFORCE = 'true';
    try {
      // Old (password-only) session cannot touch AI settings; the 2FA session can.
      expect((await app.inject({ method: 'GET', url: '/v1/admin/ai/providers', headers: h })).json().error).toBe('mfa_required');
      const h2 = { authorization: `Bearer ${ok.access_token}` };
      expect((await app.inject({ method: 'GET', url: '/v1/admin/ai/providers', headers: h2 })).statusCode).toBe(200);
      // Non-sensitive reads stay available without 2FA.
      expect((await app.inject({ method: 'GET', url: '/v1/admin/promoters', headers: h })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/v1/me', headers: h2 })).json()).toMatchObject({ session_mfa: true, mfa_enabled: true });
    } finally { delete process.env.MFA_ENFORCE; }
  });
});

describe('AI cost math and budgets', () => {
  it('meters in integer milli-paise, rounding up', () => {
    expect(costMillipaise(1_000_000, 0, 8000, 40000)).toBe(8_000_000); // ₹80 = 8000 paise
    expect(costMillipaise(1, 0, 1, 1)).toBe(1); // tiny calls are never free
    expect(() => costMillipaise(1.5, 0, 1, 1)).toThrow();
  });
  it('treats a zero budget as "no spend", not unlimited', () => {
    expect(withinBudget({ spentMillipaise: 0, budgetMinor: 0 }, 1)).toBe(false);
    expect(withinBudget({ spentMillipaise: 999_000, budgetMinor: 1000 }, 1000)).toBe(true);
    expect(withinBudget({ spentMillipaise: 999_001, budgetMinor: 1000 }, 1000)).toBe(false);
  });
});

describe('claim checker', () => {
  const ok = 'Resize your exam photo to 20 KB in your browser. Pick the photo and download the JPG.';
  it('passes truthful copy about live tools', () => expect(checkClaims(ok, FACTS, { appLive: false })).toEqual([]));
  it.each([
    ['Guaranteed selection in UPSC!', 'guarantee'],
    ['Official government tool for SSC forms', 'guarantee'],
    ['India ka #1 photo app', 'superlative'],
    ['Trusted by 5 lakh+ users', 'user_stats'],
    ['Rated 4.8 stars', 'rating'],
    ['"This app saved my form!" – Priya, Pune', 'testimonial'],
    ['Remove background from product photos', 'unavailable_feature'],
    ['Convert PDF to Word instantly', 'unavailable_feature'],
    ['Compress PDF to 100KB for free', 'unavailable_feature'],
    ['Use our document scanner', 'unavailable_feature'],
    ['Download the app from Google Play', 'app_not_live'],
    ['पक्का सिलेक्शन की गारंटी', 'guarantee'],
  ])('flags: %s', (text, rule) => {
    expect(checkClaims(text, FACTS, { appLive: false }).map((i) => i.rule)).toContain(rule);
  });
  it('allows store mentions once the app is live', () => {
    expect(checkClaims('Download the app from Google Play', FACTS, { appLive: true }).map((i) => i.rule)).not.toContain('app_not_live');
  });
  it('grounds prompts only in live tools', () => {
    const p = buildPrompt({ format: 'caption', platform: 'instagram', language: 'hi', tool_slugs: ['resize-image-to-20kb'], audience: 'students', objective: 'awareness', style: 'educational' }, 'https://docfix.ai');
    expect(p.system).toContain('TOOL: Resize Image to 20KB');
    expect(p.system).toContain('NOT available yet');
    expect(() => buildPrompt({ format: 'caption', platform: 'instagram', language: 'en', tool_slugs: ['background-remover'], audience: 'x', objective: 'y', style: 'educational' }, 'https://docfix.ai')).toThrow();
  });
});

describe('AI Content Studio (router + workflow)', () => {
  const spec = { format: 'reel_script', platform: 'instagram', language: 'hi', tool_slugs: ['resize-image-to-20kb'], audience: 'government job aspirants', objective: 'awareness', style: 'problem_solving', duration_s: 30 };
  let creator: Awaited<ReturnType<typeof makeUser>>, manager: Awaited<ReturnType<typeof makeUser>>, admin: Awaited<ReturnType<typeof makeUser>>;
  beforeAll(async () => {
    creator = await makeUser(db, ['content_creator']);
    manager = await makeUser(db, ['marketing_manager']);
    admin = await makeUser(db, ['super_admin']);
  });
  const gen = (h: Record<string, string>, s: object = spec) => app.inject({ method: 'POST', url: '/v1/admin/content/generate', headers: h, payload: s });

  it('skips providers without keys, calls the cheapest-priority one with its real request format, and meters usage', async () => {
    mode = 'ok'; calls.length = 0;
    const r = await gen(creator.h);
    expect(r.statusCode).toBe(200);
    const j = r.json();
    expect(j.provider_id).toBe('t-anthropic');
    expect(j.claim_issues).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(calls[0].headers['x-api-key']).toBe('sk-ant-test-not-real');
    expect(calls[0].headers['anthropic-version']).toBe('2023-06-01');
    expect(calls[0].body).toMatchObject({ model: 'test-model', max_tokens: 1500 });
    expect(j.cost_millipaise).toBe(costMillipaise(1200, 300, 8000, 40000));
    const usage = (await db.query(`SELECT provider_id, ok, cost_millipaise FROM ai_usage ORDER BY id`)).rows;
    expect(usage).toEqual([{ provider_id: 't-anthropic', ok: true, cost_millipaise: j.cost_millipaise }]);
  });

  it('falls back to the next provider on error (OpenAI format) and records the failure', async () => {
    mode = 'anthropic_fails'; calls.length = 0;
    const j = (await gen(creator.h)).json();
    expect(j.provider_id).toBe('t-openai');
    expect(calls.map((c) => c.url)).toEqual(['https://api.anthropic.com/v1/messages', 'https://api.openai.com/v1/chat/completions']);
    expect(calls[1].headers.authorization).toBe('Bearer sk-test-not-real');
    const fails = (await db.query(`SELECT error FROM ai_usage WHERE NOT ok`)).rows;
    expect(fails.at(-1).error).toMatch(/anthropic 529/);
  });

  it('flags false claims in AI output; flagged drafts cannot be submitted or approved until edited', async () => {
    mode = 'false_claims';
    const j = (await gen(creator.h)).json();
    const rules = j.claim_issues.map((i: { rule: string }) => i.rule);
    expect(rules).toEqual(expect.arrayContaining(['guarantee', 'user_stats', 'unavailable_feature', 'app_not_live']));
    expect((await app.inject({ method: 'POST', url: `/v1/admin/content/${j.id}/submit`, headers: creator.h })).json().error).toBe('claim_issues');

    const fixed = await app.inject({ method: 'PUT', url: `/v1/admin/content/${j.id}`, headers: creator.h,
      payload: { title: 'Exam photo 20 KB ka tension khatam', body: 'Browser mein DocFix AI kholo, photo chuno, aur 20 KB se kam ki JPG download karo.', hashtags: ['docfix'] } });
    expect(fixed.json()).toMatchObject({ version: 2, claim_issues: [] });
    const revs = (await app.inject({ method: 'GET', url: `/v1/admin/content/${j.id}/revisions`, headers: creator.h })).json();
    expect(revs[0].version).toBe(1);
    expect(revs[0].body).toContain('Guaranteed');

    expect((await app.inject({ method: 'POST', url: `/v1/admin/content/${j.id}/submit`, headers: creator.h })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/v1/admin/content/${j.id}/review`, headers: creator.h, payload: { decision: 'approve' } })).statusCode).toBe(403); // creators can't approve
    expect((await app.inject({ method: 'POST', url: `/v1/admin/content/${j.id}/review`, headers: manager.h, payload: { decision: 'approve' } })).statusCode).toBe(200);
    const list = (await app.inject({ method: 'GET', url: '/v1/admin/content?status=approved', headers: manager.h })).json();
    expect(list.map((c: { id: string }) => c.id)).toContain(j.id);

    // Editing approved content sends it back for re-approval.
    await app.inject({ method: 'PUT', url: `/v1/admin/content/${j.id}`, headers: creator.h, payload: { title: 'Exam photo 20 KB', body: 'Pick your photo and download the JPG.', hashtags: [] } });
    expect((await db.query('SELECT status FROM content_items WHERE id = $1', [j.id])).rows[0].status).toBe('draft');
  });

  it('managers cannot approve their own content; super admins can (audited)', async () => {
    const m = (await app.inject({ method: 'POST', url: '/v1/admin/content', headers: manager.h, payload: { format: 'caption', platform: 'instagram', language: 'en', tool_slugs: ['merge-pdf'], title: 'Merge PDFs', body: 'Join your PDFs into one file in the browser.', hashtags: [] } })).json();
    await app.inject({ method: 'POST', url: `/v1/admin/content/${m.id}/submit`, headers: manager.h });
    expect((await app.inject({ method: 'POST', url: `/v1/admin/content/${m.id}/review`, headers: manager.h, payload: { decision: 'approve' } })).json().error).toBe('self_review');
    const a = (await app.inject({ method: 'POST', url: '/v1/admin/content', headers: admin.h, payload: { format: 'caption', platform: 'instagram', language: 'en', tool_slugs: ['merge-pdf'], title: 'Merge', body: 'Join PDFs in the browser.', hashtags: [] } })).json();
    await app.inject({ method: 'POST', url: `/v1/admin/content/${a.id}/submit`, headers: admin.h });
    expect((await app.inject({ method: 'POST', url: `/v1/admin/content/${a.id}/review`, headers: admin.h, payload: { decision: 'approve' } })).statusCode).toBe(200);
    expect((await db.query(`SELECT details->>'self' AS self FROM audit_logs WHERE action = 'content.approve' AND entity_id = $1`, [a.id])).rows[0].self).toBe('true');
  });

  it('rejects malformed AI output without storing a draft (but still meters the call)', async () => {
    mode = 'bad_json';
    const before = (await db.query('SELECT count(*)::int n FROM content_items')).rows[0].n;
    const usageBefore = (await db.query('SELECT count(*)::int n FROM ai_usage')).rows[0].n;
    expect((await gen(creator.h)).json().error).toBe('bad_ai_output');
    expect((await db.query('SELECT count(*)::int n FROM content_items')).rows[0].n).toBe(before);
    expect((await db.query('SELECT count(*)::int n FROM ai_usage')).rows[0].n).toBe(usageBefore + 1);
  });

  it('refuses unavailable tools', async () => {
    expect((await gen(creator.h, { ...spec, tool_slugs: ['background-remover'] })).json().error).toBe('unknown_or_unavailable_tool');
  });

  it('enforces provider budgets, the global cap and the emergency stop', async () => {
    mode = 'ok';
    await db.query(`UPDATE ai_providers SET daily_budget_minor = 0 WHERE id = 't-anthropic'`);
    expect((await gen(creator.h)).json().provider_id).toBe('t-openai'); // over budget → skipped
    await db.query(`UPDATE ai_providers SET daily_budget_minor = 0 WHERE id = 't-openai'`);
    const none = (await gen(creator.h)).json();
    expect(none.error).toBe('ai_unavailable');
    expect(none.message).toMatch(/t-anthropic \(budget\).*t-openai \(budget\)/);
    await db.query(`UPDATE ai_providers SET daily_budget_minor = 1000 WHERE id IN ('t-anthropic','t-openai')`);

    await db.query(`UPDATE app_settings SET value = jsonb_set(value, '{daily_cap_minor}', '0') WHERE key = 'ai_global'`);
    expect((await gen(creator.h)).json().error).toBe('ai_global_budget');
    await db.query(`UPDATE app_settings SET value = jsonb_set(value, '{daily_cap_minor}', '10000') WHERE key = 'ai_global'`);

    // Any AI user can pull the emergency stop instantly; it blocks all generation.
    expect((await app.inject({ method: 'POST', url: '/v1/admin/ai/emergency-stop', headers: creator.h })).statusCode).toBe(200);
    expect((await gen(creator.h)).json().error).toBe('ai_stopped');
    // Only ai.manage (super admin) can turn it back off.
    expect((await app.inject({ method: 'PUT', url: '/v1/admin/ai/global', headers: manager.h, payload: { emergency_stop: false, daily_cap_minor: 10000, monthly_cap_minor: 200000 } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/v1/admin/ai/global', headers: admin.h, payload: { emergency_stop: false, daily_cap_minor: 10000, monthly_cap_minor: 200000 } })).statusCode).toBe(200);
    expect((await gen(creator.h)).statusCode).toBe(200);
  });

  it('never returns API keys and refuses to enable a paid provider without prices', async () => {
    const r = (await app.inject({ method: 'GET', url: '/v1/admin/ai/providers', headers: admin.h }));
    expect(r.body).not.toContain('sk-ant-test-not-real');
    expect(r.body).not.toContain('sk-test-not-real');
    const anth = r.json().providers.find((p: { id: string }) => p.id === 't-anthropic');
    expect(anth).toMatchObject({ key_configured: true, api_key_env: 'TEST_ANTHROPIC_KEY' });
    expect(r.json().providers.find((p: { id: string }) => p.id === 'anthropic-economy')).toMatchObject({ enabled: false, key_configured: false });
    expect((await app.inject({ method: 'PUT', url: '/v1/admin/ai/providers/anthropic-economy', headers: admin.h, payload: { enabled: true } })).json().error).toBe('prices_required');
    expect((await app.inject({ method: 'PUT', url: '/v1/admin/ai/providers/t-openai', headers: admin.h, payload: { api_key: 'sk-raw' } })).statusCode).toBe(400); // keys can't be sent at all
    expect((await app.inject({ method: 'GET', url: '/v1/admin/ai/providers', headers: creator.h })).statusCode).toBe(403);
  });

  it('records automation mode, defaulting to AI-assisted', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/admin/settings/automation-mode', headers: creator.h })).json().mode).toBe('ai_assisted');
    expect((await app.inject({ method: 'PUT', url: '/v1/admin/settings/automation-mode', headers: manager.h, payload: { mode: 'advanced' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/v1/admin/settings/automation-mode', headers: admin.h, payload: { mode: 'manual' } })).statusCode).toBe(200);
  });
});
