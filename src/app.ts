import { parseSearchCsv, searchDay, searchProperty, SEARCH_SOURCES } from './domain/search-performance.js';
import { readSearchConsole, searchConsoleConfig } from './services/search-console.js';
import { saveSearchPerformance, searchPerformance, searchPerformanceProperties } from './services/search-performance.js';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { registerRateLimiter } from './lib/rate-limit.js';
import cors from '@fastify/cors';
import { z, ZodError } from 'zod';
import type { Db } from './db/pool.js';
import { many, one, withTx } from './db/pool.js';
import { authenticate, requirePerm } from './lib/auth.js';
import { AppError, audit } from './services/core.js';
import { deleteAccount, exportAccount, lockActiveAccount } from './services/account.js';
import { effectiveEntitlement, processRevenueCatEvent } from './services/billing.js';
import { verifyRevenueCatAuth, type RcEvent } from './domain/revenuecat.js';
import { verifyRazorpaySignature } from './domain/razorpay.js';
import { fetchGoogleKeys, type KeyFetcher } from './domain/admobSsv.js';
import { approveReviewedReferral, attributeUser, creditBalance, ensureReferralCode, handleAdReward, recordToolSuccess, reverseReferral } from './services/growth.js';
import { approveProgram, createProgram, promoterDashboard, registerPromoter, setPromoterStatus } from './services/promoters.js';
import { approveEligibleCommissions, approvePayout, cancelPayout, createPayout, markPayoutPaid } from './services/commissions.js';
import { buildCampaignUrl, qrTarget } from './domain/campaign.js';
import { scenario, simulate, type SimInput } from './domain/simulator.js';
import { EVENT_NAMES } from './domain/events.js';
import { createSession, revokeAllSessions, rotateSession } from './services/sessions.js';
import { changePassword, deviceSignIn, emailSignIn, signUpWithEmail } from './services/identity.js';
import { ALL_ROLES, can } from './domain/rbac.js';
import { createHash } from 'node:crypto';
import { confirmTotp, startTotpSetup } from './services/mfa.js';
import { updateProvider, usageSummary, type AiGlobal } from './services/ai.js';
import { DURATIONS, FACTS, FORMATS, STYLES, createManual, editContent, generateContent, listContent, reviewContent, submitContent } from './services/content.js';
import { editCalendarSlot, findCalendarContent, generateCalendar, listCalendar, PLAN_LENGTHS } from './services/content-calendar.js';
import { manualPublicationHistory, readyToPost, recordManualPublication } from './services/manual-publication.js';
import { NOTIFICATION_CHANNELS, validTimeZone } from './domain/notification-policy.js';
import { applyNotificationLink, listNotificationPreferences, saveNotificationPreferences, suppressNotificationEmail } from './services/notification-preferences.js';
import { adminExams, createExam, examDetails, examSlug, publicExam, publicExams, reviseExam, verifyExam, withdrawExam } from './services/exam-requirements.js';
import { getGrowthConsent, saveGrowthConsent } from './services/growth-consent.js';
import { growthReport } from './services/growth-report.js';
import { BUDGET_CATEGORIES, expenseOptions, marketingBudget, recordMarketingExpense, saveMarketingAllocation } from './services/marketing-budget.js';
import { setting } from './services/core.js';
import { publishTelegram, telegramPublicationInfo } from './services/telegram-publication.js';
import { metaDestinations, metaPublicationInfo, publishMeta, removeMetaDestination, setMetaDestination } from './services/meta-publication.js';
import { disconnectYoutubeDestination, inspectYoutubeAsset, publishYoutube, saveYoutubeDestination, youtubeDestination, youtubeInfo } from './services/youtube-publication.js';
import { youtubeAssetName, youtubeChannelId, youtubeVisibility } from './services/youtube-provider.js';
import { affiliateCampaignReport, assignPromoter, campaignPromoterOptions, promoterResources, promotionScripts, releasePromotionScript } from './services/promoter-programs.js';
import { businessReport, reportWindow, REPORT_PERIODS } from './services/business-reports.js';
import { exportBusinessReport, REPORT_FORMATS } from './services/report-exports.js';

export interface AppOptions { db: Db; admobKeys?: KeyFetcher; siteUrl?: string; logger?: boolean; webOrigins?: string; redisUrl?: string; aiFetch?: typeof fetch; telegramFetch?: typeof fetch; metaFetch?: typeof fetch; youtubeFetch?: typeof fetch; searchConsoleFetch?: typeof fetch }

export async function buildApp(o: AppOptions): Promise<FastifyInstance> {
  const { db } = o;
  const siteUrl = o.siteUrl ?? process.env.SITE_URL ?? 'https://docfix.ai';
  const app = Fastify({
    logger: o.logger ? { serializers: {
      // Keep capability tokens and provider query data out of request logs.
      req: (request) => ({ method: request.method, url: request.url?.split('?')[0] }),
    } } : false,
    bodyLimit: 256 * 1024,
  });
  await registerRateLimiter(app, o.redisUrl ?? process.env.REDIS_URL);
  // Only the configured website origins may call the API from a browser (no wildcard).
  const origins = (o.webOrigins ?? process.env.WEB_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  await app.register(cors, { origin: origins.length ? origins : false, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], allowedHeaders: ['authorization', 'content-type'] });

  // Keep the raw body for webhook signature verification.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as unknown as { rawBody: string }).rawBody = body as string;
    try { done(null, body ? JSON.parse(body as string) : {}); } catch (e) { done(new AppError(400, 'bad_json', 'Invalid JSON') as Error, undefined); }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) return reply.status(err.status).send({ error: err.code, message: err.message });
    if (err instanceof ZodError) return reply.status(400).send({ error: 'validation', issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    if ((err as { statusCode?: number }).statusCode === 429) return reply.status(429).send({ error: 'rate_limited', message: 'Too many requests' });
    req.log.error(err);
    return reply.status(500).send({ error: 'internal', message: 'Something went wrong' });
  });

  const auth = authenticate(db);
  const authed = { preHandler: [auth] };
  const perm = (p: Parameters<typeof requirePerm>[0]) => ({ preHandler: [auth, requirePerm(p)] });

  const examId = z.object({ slug: examSlug });
  const examVersion = z.number().int().min(1).max(2147483646);
  app.get('/v1/exam-requirements', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return publicExams(db);
  });
  app.get('/v1/exam-requirements/:slug', async (req, reply) => {
    const { slug } = examId.parse(req.params);
    reply.header('Cache-Control', 'no-store');
    const item = await publicExam(db, slug);
    if (!item) throw new AppError(404, 'exam_not_found', 'Verified exam requirement not found');
    return item;
  });
  app.get('/v1/admin/exam-requirements', perm('exams.manage'), async (req) => {
    const q = z.object({ page: z.coerce.number().int().min(1).max(10000).default(1) }).parse(req.query);
    return adminExams(db, q.page);
  });
  app.post('/v1/admin/exam-requirements', perm('exams.manage'), async (req, reply) => {
    const b = z.object({ slug: examSlug, details: examDetails }).parse(req.body);
    return reply.code(201).send(await createExam(db, req.user!.id, b.slug, b.details));
  });
  app.put('/v1/admin/exam-requirements/:slug', perm('exams.manage'), async (req) => {
    const { slug } = examId.parse(req.params);
    const b = z.object({ version: examVersion, details: examDetails }).parse(req.body);
    return reviseExam(db, req.user!.id, slug, b.version, b.details);
  });
  app.post('/v1/admin/exam-requirements/:slug/verify', perm('exams.verify'), async (req) => {
    const { slug } = examId.parse(req.params);
    const { version } = z.object({ version: examVersion, checked_official_notice: z.literal(true) }).parse(req.body);
    return verifyExam(db, req.user!.id, slug, version);
  });
  app.post('/v1/admin/exam-requirements/:slug/withdraw', perm('exams.verify'), async (req) => {
    const { slug } = examId.parse(req.params);
    return withdrawExam(db, req.user!.id, slug);
  });

  app.get('/health', async () => ({ ok: true, db: !!(await one(db, 'SELECT 1 AS ok')) }));


  /* ------------------------------ Sign-in ------------------------------ */
  const strict = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };
  app.post('/v1/auth/device', strict, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const b = z.object({ device_secret: z.string(), platform: z.enum(['android', 'ios', 'web']) }).parse(req.body);
    const r = await deviceSignIn(db, b.device_secret, b.platform);
    return { ...await createSession(db, r.userId), created: r.created };
  });
  app.post('/v1/auth/signup', strict, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const b = z.object({ email: z.string().email().max(200), password: z.string(), display_name: z.string().max(120).optional() }).parse(req.body);
    const r = await signUpWithEmail(db, b.email, b.password, b.display_name);
    return createSession(db, r.userId);
  });
  app.post('/v1/auth/login', strict, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const b = z.object({ email: z.string().email().max(200), password: z.string().max(200), totp: z.string().regex(/^\d{6}$/).optional() }).parse(req.body);
    const r = await emailSignIn(db, b.email, b.password, b.totp);
    return createSession(db, r.userId, r.mfa, r.authVersion);
  });
  app.post('/v1/auth/refresh', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const b = z.object({ refresh_token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).parse(req.body);
    return rotateSession(db, b.refresh_token);
  });
  app.post('/v1/auth/sign-out', authed, async (req) => {
    const { id, sessionId } = req.user!;
    if (sessionId) await withTx(db, async (tx) => {
      const result = await tx.query('UPDATE auth_sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL', [sessionId, id]);
      if (result.rowCount) await audit(tx, id, 'auth.session_revoked', 'user', id);
    });
    return { ok: true };
  });
  app.post('/v1/auth/sign-out-everywhere', { ...authed, ...strict }, async (req) => {
    const { id } = req.user!;
    await withTx(db, async (tx) => {
      await revokeAllSessions(tx, id);
      await audit(tx, id, 'auth.sessions_revoked', 'user', id);
    });
    return { ok: true };
  });
  app.post('/v1/me/password', { ...authed, ...strict }, async (req) => {
    const b = z.object({ current_password: z.string().max(200), new_password: z.string() }).parse(req.body);
    await changePassword(db, req.user!.id, b.current_password, b.new_password);
    return { ok: true };
  });
  app.get('/v1/me/export', { ...authed, ...strict }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store').header('Content-Disposition', 'attachment; filename="docfix-account.json"');
    return exportAccount(db, req.user!.id);
  });
  app.delete('/v1/me', { ...authed, ...strict }, async (req, reply) => {
    z.object({ confirm: z.literal(true) }).parse(req.body);
    await deleteAccount(db, req.user!.id, req.user!.mfa);
    return reply.code(204).send();
  });
  app.get('/v1/me', authed, async (req) => {
    const m = await one<{ on: Date | null }>(db, 'SELECT totp_enabled_at AS on FROM password_credentials WHERE user_id = $1', [req.user!.id]);
    return { id: req.user!.id, roles: req.user!.roles, promoter_id: req.user!.promoterId, session_mfa: req.user!.mfa, mfa_enabled: !!m?.on };
  });
  app.get('/v1/me/analytics-consent', authed, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return getGrowthConsent(db, req.user!.id);
  });
  app.put('/v1/me/analytics-consent', { ...authed, ...strict }, async (req) => {
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    return saveGrowthConsent(db, req.user!.id, enabled);
  });

  app.get('/v1/me/notifications', authed, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { preferences: await listNotificationPreferences(db, req.user!.id) };
  });
  app.put('/v1/me/notifications/:channel', { ...authed, ...strict }, async (req) => {
    const { channel } = z.object({ channel: z.enum(NOTIFICATION_CHANNELS) }).parse(req.params);
    const minute = z.number().int().min(0).max(1439).nullable();
    const b = z.object({
      enabled: z.boolean(), timezone: z.string().max(100).refine(validTimeZone), quiet_start: minute, quiet_end: minute,
      weekly_cap: z.number().int().min(1).max(7), resend_confirmation: z.boolean().optional(),
    }).refine((v) => (v.quiet_start === null && v.quiet_end === null) ||
      (v.quiet_start !== null && v.quiet_end !== null && v.quiet_start !== v.quiet_end)).parse(req.body);
    return saveNotificationPreferences(db, req.user!.id, channel, b);
  });
  app.post('/v1/admin/notifications/suppressions', perm('notifications.manage'), async (req) => {
    const { email } = z.object({ email: z.email().max(200) }).parse(req.body);
    return suppressNotificationEmail(db, req.user!.id, email);
  });

  await app.register(async (router) => {
    router.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 2048 }, (_req, _body, done) => done(null, null));
    const params = z.object({ purpose: z.enum(['confirm', 'unsubscribe']) });
    const query = z.object({ token: z.string().max(512).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/) });
    const protectedHeaders = (reply: FastifyReply) => reply.header('Cache-Control', 'no-store')
      .header('Referrer-Policy', 'no-referrer').header('Content-Security-Policy', "default-src 'none'; form-action 'self'; frame-ancestors 'none'");
    router.get('/:purpose', strict, async (req, reply) => {
      protectedHeaders(reply);
      const { purpose } = params.parse(req.params);
      const { token } = query.parse(req.query);
      const title = purpose === 'confirm' ? 'Confirm email updates' : 'Unsubscribe from email updates';
      return reply.type('text/html; charset=utf-8').send(
        '<!doctype html><html lang="en"><meta charset="utf-8"><title>' + title + '</title><h1>' + title + '</h1>' +
        '<form method="post" action="/v1/notifications/' + purpose + '?token=' + token + '"><button>' + title + '</button></form></html>');
    });
    router.post('/:purpose', strict, async (req, reply) => {
      protectedHeaders(reply);
      const { purpose } = params.parse(req.params);
      await applyNotificationLink(db, purpose, query.parse(req.query).token);
      if (req.headers.accept?.includes('text/html')) {
        return reply.type('text/html; charset=utf-8').send('<!doctype html><html lang="en"><title>Preferences updated</title><h1>Email preferences updated</h1></html>');
      }
      return { ok: true };
    });
  }, { prefix: '/v1/notifications' });

  app.post('/v1/me/mfa/setup', { ...authed, ...strict }, async (req) => startTotpSetup(db, req.user!.id));
  app.post('/v1/me/mfa/confirm', { ...authed, ...strict }, async (req) => {
    const b = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    await confirmTotp(db, req.user!.id, b.code);
    return { ok: true, note: 'Sign in again with your code to unlock sensitive actions' };
  });

  /* ------------------------------ Webhooks ------------------------------ */
  app.post('/v1/webhooks/revenuecat', async (req, reply) => {
    if (!verifyRevenueCatAuth(req.headers.authorization, process.env.REVENUECAT_WEBHOOK_SECRET)) throw new AppError(401, 'bad_signature', 'Invalid webhook authorization');
    const body = req.body as { event?: RcEvent };
    if (!body?.event?.id || !body.event.type) throw new AppError(400, 'bad_event', 'Missing event');
    const r = await processRevenueCatEvent(db, body.event);
    return reply.send(r); // 200 for duplicates too, so RevenueCat stops retrying
  });

  app.post('/v1/webhooks/razorpay', async (req) => {
    const raw = (req as unknown as { rawBody: string }).rawBody;
    if (!verifyRazorpaySignature(raw, req.headers['x-razorpay-signature'] as string, process.env.RAZORPAY_WEBHOOK_SECRET)) {
      throw new AppError(401, 'bad_signature', 'Invalid Razorpay signature');
    }
    const ev = req.body as { event?: string; payload?: unknown };
    // Razorpay sends x-razorpay-event-id; fall back to a hash of the signed body so retries stay idempotent.
    const id = (req.headers['x-razorpay-event-id'] as string) || `sha256:${createHash('sha256').update(raw).digest('hex')}`;
    const ins = await db.query(`INSERT INTO billing_events(provider, external_id, event_type, environment, payload)
      VALUES ('razorpay',$1,$2,$3,$4) ON CONFLICT DO NOTHING`, [id, ev.event ?? 'unknown', process.env.RAZORPAY_ENV === 'production' ? 'production' : 'sandbox', ev]);
    // Web plan fulfilment is intentionally not enabled until web pricing and GST invoicing are approved (see PAYMENT_INTEGRATION.md).
    return { status: ins.rowCount ? 'recorded' : 'duplicate' };
  });

  app.get('/v1/admob/ssv', async (req) => {
    const raw = req.url.split('?')[1] ?? '';
    try {
      return await handleAdReward(db, raw, o.admobKeys ?? fetchGoogleKeys);
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError(400, 'ssv_rejected', (e as Error).message);
    }
  });

  /* ---------------------------- Public tracking ---------------------------- */
  app.post('/v1/track/landing', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const b = z.object({ code: z.string().regex(/^[A-Z0-9]{4,16}$/), event: z.enum(['scan', 'store_redirect', 'manual_code_shown']), platform: z.enum(['android', 'ios', 'desktop']) }).parse(req.body);
    await db.query('INSERT INTO landing_events(code, event, platform) VALUES ($1,$2,$3)', [b.code, b.event, b.platform]);
    return { ok: true };
  });

  const PII_KEYS = /name|email|phone|file|text|ocr|password|token|address/i;
  app.post('/v1/events', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const b = z.object({
      event_id: z.string().uuid(), name: z.enum(EVENT_NAMES), platform: z.enum(['web', 'android', 'ios']),
      anon_id: z.string().max(64).optional(), occurred_at: z.string().datetime(),
      props: z.record(z.string(), z.union([z.string().max(100), z.number(), z.boolean()])).default({}),
    }).parse(req.body);
    const bad = Object.keys(b.props).filter((k) => PII_KEYS.test(k));
    if (bad.length) throw new AppError(400, 'pii_rejected', `Properties not allowed in analytics: ${bad.join(', ')}`);
    const r = await db.query(`INSERT INTO analytics_events(event_id, name, anon_id, platform, props, occurred_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [b.event_id, b.name, b.anon_id ?? null, b.platform, b.props, b.occurred_at]);
    return { stored: r.rowCount === 1, duplicate: r.rowCount === 0 };
  });

  /* ------------------------------- Customer ------------------------------- */
  app.get('/v1/me/entitlement', authed, async (req) => ({ ...(await effectiveEntitlement(db, req.user!.id)), credits: await creditBalance(db, req.user!.id) }));

  app.get('/v1/me/referral', authed, async (req) => {
    const code = await ensureReferralCode(db, req.user!.id);
    const counts = await many<{ status: string; n: number }>(db, 'SELECT status, count(*)::int AS n FROM referral_events WHERE referrer_id = $1 GROUP BY status', [req.user!.id]);
    const rewards = await many(db, 'SELECT tier_count, reward_type, amount, status, expires_at, created_at FROM referral_rewards WHERE user_id = $1 ORDER BY tier_count', [req.user!.id]);
    const by = Object.fromEntries(counts.map((c) => [c.status, c.n]));
    return {
      code, url: buildCampaignUrl({ baseUrl: siteUrl, path: '/download-app', utm_source: 'referral', utm_medium: 'user_share', utm_campaign: 'referral_program', ref: code }),
      qr_url: qrTarget(siteUrl, code),
      pending: (by.pending ?? 0) + (by.under_review ?? 0), successful: by.qualified ?? 0, rewards,
    };
  });

  app.post('/v1/me/attribution', authed, async (req) => {
    const b = z.object({
      ref: z.string().max(20).optional(), partner: z.string().max(20).optional(),
      utm: z.record(z.string(), z.string().regex(/^[A-Za-z0-9_\-.]{1,64}$/)).optional(), confidence: z.enum(['confirmed', 'self_reported']),
    }).parse(req.body);
    return attributeUser(db, req.user!.id, b);
  });

  app.post('/v1/me/tool-success', { ...authed, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const b = z.object({ tool: z.string().regex(/^[a-z0-9-]{2,64}$/) }).parse(req.body);
    return recordToolSuccess(db, req.user!.id, b.tool);
  });

  /* ------------------------------- Promoters ------------------------------- */
  app.post('/v1/promoters/register', authed, async (req) => {
    const b = z.object({
      kind: z.enum(['partner', 'affiliate']), business_name: z.string().min(2).max(120), owner_name: z.string().min(2).max(120),
      category: z.string().min(2).max(60), city: z.string().min(2).max(60), state: z.string().min(2).max(60),
      country: z.string().length(2).optional(), address: z.string().max(300).optional(), gstin: z.string().max(15).optional(),
      channel_url: z.string().url().max(300).optional(),
    }).parse(req.body);
    return registerPromoter(db, req.user!.id, b);
  });

  app.get('/v1/promoters/application', authed, async (req) =>
    ({ application: await one(db, 'SELECT kind, code, business_name, status, created_at FROM promoters WHERE user_id = $1', [req.user!.id]) }));

  // A promoter only ever sees their own record (scope taken from the session, never from the request).
  app.get('/v1/promoters/me', perm('self.promoter'), async (req) => {
    if (!req.user!.promoterId) throw new AppError(403, 'not_promoter', 'No approved promoter account');
    const d = await promoterDashboard(db, req.user!.promoterId);
    const code = (d.promoter as { code: string }).code;
    return { ...d, link: buildCampaignUrl({ baseUrl: siteUrl, path: '/download-app', utm_source: 'partner', utm_medium: 'qr', utm_campaign: 'partner_program', partner: code }), qr_url: qrTarget(siteUrl, code) };
  });

  app.get('/v1/promoters/me/resources', perm('self.promoter'), async (req, reply) => {
    if (!req.user!.promoterId) throw new AppError(403, 'not_promoter', 'No approved promoter account');
    reply.header('Cache-Control', 'no-store');
    return promoterResources(db, req.user!.promoterId, siteUrl);
  });

  app.get('/v1/promoters/me/commissions', perm('self.promoter'), async (req) => {
    const q = z.object({ page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
    return many(db, `SELECT id, kind, net_minor, percent_bps, amount_minor, currency, status, eligible_after, created_at
      FROM commission_ledger WHERE promoter_id = $1 ORDER BY created_at DESC LIMIT 50 OFFSET $2`, [req.user!.promoterId, (q.page - 1) * 50]);
  });

  /* --------------------------------- Admin --------------------------------- */

  app.post('/v1/admin/users/:id/roles', perm('users.manage'), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ role: z.enum(ALL_ROLES as [string, ...string[]]), action: z.enum(['grant', 'revoke']) }).parse(req.body);
    if (['partner', 'affiliate', 'customer'].includes(b.role)) throw new AppError(400, 'managed_role', 'Partner/affiliate roles follow promoter approval');
    if (b.action === 'revoke' && b.role === 'super_admin' && id === req.user!.id) throw new AppError(400, 'self_lockout', 'You cannot remove your own super admin role');
    if (b.action === 'grant') await db.query('INSERT INTO user_roles(user_id, role) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, b.role]);
    else await db.query('DELETE FROM user_roles WHERE user_id = $1 AND role = $2', [id, b.role]);
    await audit(db, req.user!.id, `role.${b.action}`, 'user', id, { role: b.role });
    return { ok: true };
  });


  app.get('/v1/admin/promoters/:id', perm('promoters.read'), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const promoter = await one(db, 'SELECT id, kind, code, business_name, owner_name, category, city, state, country, address, gstin, channel_url, status, approved_at, created_at FROM promoters WHERE id = $1', [id]);
    if (!promoter) throw new AppError(404, 'not_found', 'Promoter not found');
    const programs = await many(db, 'SELECT id, percent_bps, recurring, recurring_months, fixed_per_activation_minor, status, valid_from, valid_to, created_at FROM commission_programs WHERE promoter_id = $1 ORDER BY created_at DESC', [id]);
    const payout_details = await one(db, 'SELECT method, details_masked, updated_at FROM promoter_payout_details WHERE promoter_id = $1', [id]);
    const ledger = await many(db, 'SELECT status, count(*)::int AS lines, coalesce(sum(amount_minor),0)::bigint AS total_minor FROM commission_ledger WHERE promoter_id = $1 GROUP BY status', [id]);
    return { promoter, programs, payout_details, ledger };
  });
  app.get('/v1/admin/commissions', perm('commissions.read'), async (req) => {
    const q = z.object({ status: z.enum(['pending', 'under_review', 'approved', 'rejected', 'reversed', 'paid']).optional(), promoter_id: z.string().uuid().optional(), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
    return many(db, `SELECT c.id, c.kind, c.net_minor, c.percent_bps, c.amount_minor, c.status, c.eligible_after, c.payout_id, c.created_at, p.code, p.business_name
      FROM commission_ledger c JOIN promoters p ON p.id = c.promoter_id WHERE ($1::text IS NULL OR c.status = $1) AND ($2::uuid IS NULL OR c.promoter_id = $2)
      ORDER BY c.created_at DESC LIMIT 100 OFFSET $3`, [q.status ?? null, q.promoter_id ?? null, (q.page - 1) * 100]);
  });

  /* ---------------------- Phase 3: AI provider management ---------------------- */
  app.get('/v1/admin/ai/providers', perm('ai.manage'), async () => ({
    global: await setting<AiGlobal>(db, 'ai_global'), providers: await usageSummary(db),
    note: 'Costs are metered from provider-reported token usage × the prices entered here. Check prices against the provider invoice monthly.',
  }));
  app.put('/v1/admin/ai/providers/:id', perm('ai.manage'), async (req) => {
    const { id } = z.object({ id: z.string().regex(/^[a-z0-9_-]{2,40}$/) }).parse(req.params);
    const b = z.object({
      enabled: z.boolean().optional(), model: z.string().min(1).max(80).optional(), priority: z.number().int().min(0).max(10000).optional(),
      tier: z.enum(['economy', 'standard', 'premium']).optional(), input_paise_per_mtok: z.number().int().min(0).optional(), output_paise_per_mtok: z.number().int().min(0).optional(),
      daily_budget_minor: z.number().int().min(0).optional(), monthly_budget_minor: z.number().int().min(0).optional(),
      max_output_tokens: z.number().int().min(16).max(16000).optional(), timeout_ms: z.number().int().min(1000).max(120000).optional(),
      api_key_env: z.string().regex(/^[A-Z][A-Z0-9_]{2,60}$/).optional(),
    }).strict().parse(req.body);
    await updateProvider(db, req.user!.id, id, b);
    return { ok: true };
  });
  app.put('/v1/admin/ai/global', perm('ai.manage'), async (req) => {
    const b = z.object({ emergency_stop: z.boolean(), daily_cap_minor: z.number().int().min(0), monthly_cap_minor: z.number().int().min(0) }).parse(req.body);
    await db.query(`UPDATE app_settings SET value = $1, updated_by = $2, updated_at = now() WHERE key = 'ai_global'`, [b, req.user!.id]);
    await audit(db, req.user!.id, b.emergency_stop ? 'ai.emergency_stop_on' : 'ai.global_update', 'setting', 'ai_global', b);
    return { ok: true };
  });
  // Emergency stop is intentionally NOT behind two-factor: anyone with ai.use can stop spending instantly.
  app.post('/v1/admin/ai/emergency-stop', perm('ai.use'), async (req) => {
    await db.query(`UPDATE app_settings SET value = jsonb_set(value, '{emergency_stop}', 'true'), updated_by = $1, updated_at = now() WHERE key = 'ai_global'`, [req.user!.id]);
    await audit(db, req.user!.id, 'ai.emergency_stop_on', 'setting', 'ai_global');
    return { ok: true };
  });

  /* ------------------------ Phase 3: AI Content Studio ------------------------ */
  app.get('/v1/admin/content/options', perm('content.manage'), async () => ({
    formats: FORMATS, styles: STYLES, durations: DURATIONS, languages: ['en', 'hi', 'mr', 'hinglish'],
    tools: FACTS.live.map((t) => ({ slug: t.slug, name: t.name, category: t.category })),
    platforms: ['instagram', 'youtube', 'facebook', 'whatsapp', 'telegram', 'linkedin', 'pinterest', 'x', 'email', 'website', 'play_store', 'app_store'],
  }));
  app.post('/v1/admin/content/generate', { ...perm('ai.use'), config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    if (!can(req.user!.roles, 'content.manage')) throw new AppError(403, 'forbidden', 'Missing permission content.manage');
    const b = z.object({
      format: z.enum(FORMATS), platform: z.string().min(2).max(30), language: z.enum(['en', 'hi', 'mr', 'hinglish']),
      tool_slugs: z.array(z.string()).min(1).max(5), audience: z.string().min(2).max(200), objective: z.string().min(2).max(200),
      style: z.enum(STYLES), duration_s: z.union(DURATIONS.map((d) => z.literal(d)) as unknown as [z.ZodLiteral<15>, z.ZodLiteral<30>]).optional(),
      country: z.string().length(2).optional(), campaign_utm: z.string().max(64).optional(),
    }).parse(req.body);
    return generateContent(db, req.user!.id, b as never, siteUrl, o.aiFetch);
  });
  app.post('/v1/admin/content', perm('content.manage'), async (req) => {
    const b = z.object({ format: z.string().min(2).max(40), platform: z.string().min(2).max(30), language: z.string().min(2).max(10), tool_slugs: z.array(z.string()).min(1).max(5),
      title: z.string().min(2).max(200), body: z.string().min(2).max(20000), hashtags: z.array(z.string().max(40)).max(15).default([]) }).parse(req.body);
    return createManual(db, req.user!.id, b);
  });
  app.get('/v1/admin/content', perm('content.manage'), async (req) => {
    const q = z.object({ status: z.enum(['draft', 'pending_approval', 'approved', 'rejected', 'archived']).optional(), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
    return listContent(db, q.status, q.page);
  });
  app.put('/v1/admin/content/:id', perm('content.manage'), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ title: z.string().min(2).max(200), body: z.string().min(2).max(20000), hashtags: z.array(z.string().max(40)).max(15).default([]) }).parse(req.body);
    return editContent(db, req.user!.id, id, b);
  });
  app.post('/v1/admin/content/:id/submit', perm('content.manage'), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    await submitContent(db, req.user!.id, id);
    return { ok: true };
  });
  app.post('/v1/admin/content/:id/review', perm('content.approve'), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ decision: z.enum(['approve', 'reject']), note: z.string().max(500).optional() }).parse(req.body);
    await reviewContent(db, req.user!, id, b.decision, b.note);
    return { ok: true };
  });
  app.get('/v1/admin/content/:id/revisions', perm('content.manage'), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return many(db, 'SELECT version, title, body, hashtags, edited_by, created_at FROM content_revisions WHERE content_id = $1 ORDER BY version DESC', [id]);
  });

  /* -------------------- Phase 3: automation mode (§37) -------------------- */
  app.get('/v1/admin/content/:id/ready-to-post', perm('content.manage'), async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    reply.header('Cache-Control', 'no-store');
    return readyToPost(db, id);
  });
  app.get('/v1/admin/content/:id/publications', perm('content.manage'), async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    return manualPublicationHistory(db, id);
  });
  app.post('/v1/admin/content/:id/publications', perm('content.publish'), async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const b = z.object({
      version: z.number().int().min(1),
      post_url: z.url().max(2048),
      utm_campaign: z.string().max(64).regex(/^[a-z0-9]+(_[a-z0-9]+)*$/),
    }).parse(req.body);
    return reply.code(201).send(await recordManualPublication(db, req.user!.id, id, b));
  });

  app.get('/v1/admin/content/:id/telegram', perm('content.telegram'), async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    reply.header('Cache-Control', 'no-store');
    return telegramPublicationInfo(db, id);
  });
  app.post('/v1/admin/content/:id/telegram', {
    ...perm('content.telegram'), config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { version } = z.object({ version: z.number().int().positive().max(2147483647) }).strict().parse(req.body);
    reply.header('Cache-Control', 'no-store');
    return publishTelegram(db, req.user!.id, id, version, o.telegramFetch);
  });

  const metaPlatform = z.enum(['facebook', 'instagram']);
  const metaAccount = z.string().regex(/^[0-9]{1,32}$/);
  const metaParams = z.object({ platform: metaPlatform });
  app.get('/v1/admin/meta/destinations', perm('settings.manage'), async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return metaDestinations(db);
  });
  app.put('/v1/admin/meta/destinations/:platform', perm('settings.manage'), async (req, reply) => {
    const { platform } = metaParams.parse(req.params);
    // Reject malformed secrets without echoing the submitted value.
    const result = z.object({ account_id: metaAccount, access_token: z.string().regex(/^[A-Za-z0-9._-]{12,2048}$/) }).strict().safeParse(req.body);
    if (!result.success) throw new AppError(400, 'invalid_meta_destination', 'Enter a valid account ID and access token.');
    reply.header('Cache-Control', 'no-store');
    return setMetaDestination(db, req.user!.id, platform, result.data.account_id, result.data.access_token);
  });
  app.delete('/v1/admin/meta/destinations/:platform', perm('settings.manage'), async (req) => {
    const { platform } = metaParams.parse(req.params);
    return removeMetaDestination(db, req.user!.id, platform);
  });
  app.get('/v1/admin/content/:id/meta', perm('content.meta'), async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    reply.header('Cache-Control', 'no-store');
    return metaPublicationInfo(db, id);
  });
  app.post('/v1/admin/content/:id/meta', {
    ...perm('content.meta'), config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const input = z.object({
      version: z.number().int().positive().max(2147483647), platform: metaPlatform,
      account_id: metaAccount, confirmed: z.literal(true), image_url: z.url().max(2048).nullable(),
    }).strict().parse(req.body);
    reply.header('Cache-Control', 'no-store');
    return publishMeta(db, req.user!.id, id, input, o.metaFetch);
  });

  const youtubeId = z.object({ id: z.uuid() });
  const channelId = z.string().regex(youtubeChannelId);
  const assetName = z.string().regex(youtubeAssetName);
  const searchSource = z.enum(SEARCH_SOURCES);
  const searchPropertyInput = z.string().trim().min(1).max(255);
  app.get('/v1/admin/seo/search-console', perm('seo.read'), async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { property: searchConsoleConfig()?.property ?? null };
  });
  app.post('/v1/admin/seo/search-console/sync', {
    ...perm('seo.manage'), config: { rateLimit: { max: 3, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const range = z.object({ start: z.string().max(10), end: z.string().max(10) }).strict().parse(req.body);
    const start = searchDay(range.start);
    const end = searchDay(range.end);
    if (end < start || Date.parse(end) - Date.parse(start) > 30 * 86_400_000) {
      throw new AppError(400, 'invalid_search_range', 'Choose a Search Console date range of up to 31 days.');
    }
    const config = searchConsoleConfig();
    if (!config) throw new AppError(503, 'search_console_unavailable', 'Search Console credentials are unavailable on the server.');
    const { rows, skipped } = await readSearchConsole(config, start, end, o.searchConsoleFetch);
    reply.header('Cache-Control', 'no-store');
    const saved = await saveSearchPerformance(db, req.user!.id, config.property, 'verified', rows);
    return { ...saved, start, end, skipped };
  });
  app.get('/v1/admin/seo/properties', perm('seo.read'), async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return searchPerformanceProperties(db);
  });
  app.get('/v1/admin/seo/performance', perm('seo.read'), async (req, reply) => {
    const range = z.object({ property: searchPropertyInput, source: searchSource, start: z.string(), end: z.string() }).strict().parse(req.query);
    const start = searchDay(range.start);
    const end = searchDay(range.end);
    if (end < start || Date.parse(end) - Date.parse(start) > 365 * 86_400_000) {
      throw new AppError(400, 'invalid_search_range', 'Choose a date range of up to 366 days.');
    }
    reply.header('Cache-Control', 'no-store');
    return searchPerformance(db, searchProperty(range.property), range.source, start, end);
  });
  app.post('/v1/admin/seo/import', {
    ...perm('seo.manage'), config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const input = z.object({ property: searchPropertyInput, csv: z.string().min(1).max(220_000) }).strict().safeParse(req.body);
    if (!input.success) throw new AppError(400, 'invalid_search_csv', 'Enter a property and CSV within the import size limit.');
    const property = searchProperty(input.data.property);
    const rows = parseSearchCsv(property, input.data.csv);
    reply.header('Cache-Control', 'no-store');
    return saveSearchPerformance(db, req.user!.id, property, 'imported', rows);
  });

  app.get('/v1/admin/youtube/destination', perm('settings.manage'), async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return youtubeDestination(db);
  });
  app.put('/v1/admin/youtube/destination', perm('settings.manage'), async (req, reply) => {
    const payload = z.object({ channel_id: channelId, refresh_token: z.string().regex(/^[A-Za-z0-9._~+/-]{12,4096}$/) }).strict().safeParse(req.body);
    if (!payload.success) throw new AppError(400, 'invalid_youtube_destination', 'Enter a valid channel ID and OAuth refresh token.');
    reply.header('Cache-Control', 'no-store');
    return saveYoutubeDestination(db, req.user!.id, payload.data.channel_id, payload.data.refresh_token);
  });
  app.delete('/v1/admin/youtube/destination', perm('settings.manage'), async (req) =>
    disconnectYoutubeDestination(db, req.user!.id));
  app.get('/v1/admin/content/:id/youtube', perm('content.youtube'), async (req, reply) => {
    const { id } = youtubeId.parse(req.params);
    reply.header('Cache-Control', 'no-store');
    return youtubeInfo(db, id);
  });
  app.post('/v1/admin/content/:id/youtube/asset', {
    ...perm('content.youtube'), config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    youtubeId.parse(req.params);
    const { asset_name } = z.object({ asset_name: assetName }).strict().parse(req.body);
    reply.header('Cache-Control', 'no-store');
    return inspectYoutubeAsset(asset_name);
  });
  app.post('/v1/admin/content/:id/youtube', {
    ...perm('content.youtube'), config: { rateLimit: { max: 6, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const { id } = youtubeId.parse(req.params);
    const input = z.object({ version: z.number().int().positive().max(2147483647), channel_id: channelId,
      asset_name: assetName, asset_sha256: z.string().regex(/^[a-f0-9]{64}$/), visibility: z.enum(youtubeVisibility),
      made_for_kids: z.boolean(), confirmed: z.literal(true),
    }).strict().parse(req.body);
    reply.header('Cache-Control', 'no-store');
    return publishYoutube(db, req.user!.id, id, input, o.youtubeFetch);
  });

  const calendarDay = z.iso.date().refine((day) => day >= '1900-01-01' && day <= '9998-12-31');
  const calendarPlatform = z.string().trim().min(2).max(30);
  app.get('/v1/admin/content-calendar', perm('content.calendar'), async (req) => {
    const q = z.object({ start: calendarDay, days: z.coerce.number().int().min(1).max(365).default(7) }).parse(req.query);
    return listCalendar(db, q.start, q.days);
  });
  app.get('/v1/admin/content-calendar/content', perm('content.calendar'), async (req) => {
    const q = z.object({ q: z.string().trim().min(1).max(200) }).parse(req.query);
    return findCalendarContent(db, q.q);
  });
  app.post('/v1/admin/content-calendar/generate', perm('content.calendar'), async (req) => {
    const b = z.object({ start: calendarDay, days: z.literal(PLAN_LENGTHS), platform: calendarPlatform }).parse(req.body);
    return generateCalendar(db, req.user!.id, b.start, b.days, b.platform);
  });
  app.put('/v1/admin/content-calendar/:id', perm('content.calendar'), async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const b = z.object({
      day: calendarDay, slot: z.number().int().min(1).max(3), topic: z.string().trim().min(2).max(200),
      tool_slug: z.string().max(200), content_id: z.uuid().nullable(), platform: calendarPlatform,
      status: z.enum(['planned', 'skipped']), version: z.number().int().min(1).max(2147483646),
    }).parse(req.body);
    return editCalendarSlot(db, req.user!.id, id, b);
  });

  app.get('/v1/admin/settings/automation-mode', perm('content.manage'), async () => ({
    mode: await setting<string>(db, 'automation_mode'),
    note: 'Official social publishing requires Semi-automatic or Advanced mode and an explicit confirmation for each approved post or retry.',
  }));
  app.put('/v1/admin/settings/automation-mode', perm('settings.manage'), async (req) => {
    const b = z.object({ mode: z.enum(['manual', 'ai_assisted', 'semi_automatic', 'advanced']) }).parse(req.body);
    await db.query(`UPDATE app_settings SET value = $1, updated_by = $2, updated_at = now() WHERE key = 'automation_mode'`, [JSON.stringify(b.mode), req.user!.id]);
    await audit(db, req.user!.id, 'settings.automation_mode', 'setting', 'automation_mode', b);
    return { ok: true };
  });

  app.get('/v1/admin/promoters', perm('promoters.read'), async (req) => {
    const q = z.object({ status: z.enum(['pending', 'approved', 'rejected', 'suspended']).optional(), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
    return many(db, `SELECT id, kind, code, business_name, owner_name, category, city, state, status, created_at FROM promoters
      WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC LIMIT 50 OFFSET $2`, [q.status ?? null, (q.page - 1) * 50]);
  });
  app.post('/v1/admin/promoters/:id/status', perm('promoters.approve'), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ status: z.enum(['approved', 'rejected', 'suspended']) }).parse(req.body);
    await setPromoterStatus(db, req.user!.id, id, b.status);
    return { ok: true };
  });
  app.put('/v1/admin/promoters/:id/payout-details', perm('commissions.manage'), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ method: z.enum(['upi', 'bank']), details_masked: z.string().min(4).max(60), provider_ref: z.string().max(100).optional() }).parse(req.body);
    await db.query(`INSERT INTO promoter_payout_details(promoter_id, method, details_masked, provider_ref) VALUES ($1,$2,$3,$4)
      ON CONFLICT (promoter_id) DO UPDATE SET method = EXCLUDED.method, details_masked = EXCLUDED.details_masked, provider_ref = EXCLUDED.provider_ref, updated_at = now()`,
      [id, b.method, b.details_masked, b.provider_ref ?? null]);
    await audit(db, req.user!.id, 'promoter.payout_details', 'promoter', id, { method: b.method });
    return { ok: true };
  });
  app.post('/v1/admin/promoters/:id/programs', perm('commissions.manage'), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({
      percent_bps: z.number().int().min(0).max(5000), recurring: z.boolean(), recurring_months: z.number().int().min(1).max(120).nullable().optional(),
      fixed_per_activation_minor: z.number().int().min(0).max(100_000), valid_from: z.string().datetime().optional(), valid_to: z.string().datetime().optional(),
    }).parse(req.body);
    return createProgram(db, req.user!.id, id, b);
  });
  app.post('/v1/admin/programs/:id/approve', perm('commission_programs.approve'), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    await approveProgram(db, req.user!.id, id);
    return { ok: true };
  });
  app.post('/v1/admin/commissions/approve-eligible', perm('commissions.manage'), async (req) => {
    const b = z.object({ promoter_id: z.string().uuid().optional() }).parse(req.body ?? {});
    return { approved: await approveEligibleCommissions(db, req.user!.id, b.promoter_id) };
  });
  app.get('/v1/admin/payouts', perm('commissions.read'), async () =>
    many(db, `SELECT p.*, pr.business_name, pr.code FROM payouts p JOIN promoters pr ON pr.id = p.promoter_id ORDER BY p.created_at DESC LIMIT 100`));
  app.post('/v1/admin/payouts', perm('payouts.create'), async (req) => {
    const b = z.object({ promoter_id: z.string().uuid() }).parse(req.body);
    return createPayout(db, req.user!.id, b.promoter_id);
  });
  app.post('/v1/admin/payouts/:id/approve', perm('payouts.approve'), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    await approvePayout(db, req.user!.id, id);
    return { ok: true };
  });
  app.post('/v1/admin/payouts/:id/mark-paid', perm('payouts.mark_paid'), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ reference: z.string() }).parse(req.body);
    await markPayoutPaid(db, req.user!.id, id, b.reference);
    return { ok: true };
  });
  app.post('/v1/admin/payouts/:id/cancel', perm('payouts.approve'), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    await cancelPayout(db, req.user!.id, id);
    return { ok: true };
  });

  app.post('/v1/admin/referrals/:id/approve', perm('fraud.review'), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return { granted: await approveReviewedReferral(db, req.user!.id, id) };
  });
  app.post('/v1/admin/referrals/:id/reverse', perm('fraud.review'), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ reason: z.string().min(3).max(300) }).parse(req.body);
    return reverseReferral(db, req.user!.id, id, b.reason);
  });
  app.get('/v1/admin/fraud-cases', perm('fraud.review'), async () => many(db, `SELECT * FROM fraud_cases WHERE status = 'open' ORDER BY score DESC, created_at LIMIT 100`));

  app.post('/v1/admin/campaigns', perm('campaigns.manage'), async (req, reply) => {
    const b = z.object({
      name: z.string().min(2).max(120), objective: z.string().max(300).optional(), channel: z.string().min(2).max(40),
      country: z.string().length(2).default('IN'), language: z.enum(['en', 'hi', 'mr']).default('en'),
      utm_source: z.string().min(1).max(64), utm_medium: z.string().min(1).max(64), utm_campaign: z.string().min(1).max(64),
      utm_content: z.string().max(64).optional(), utm_term: z.string().max(64).optional(), landing_path: z.string().regex(/^\/(?!\/)[a-z0-9\-/]*$/).default('/'),
      promoter_id: z.string().uuid().optional(), starts_on: z.string().date().optional(), ends_on: z.string().date().optional(),
      planned_budget_minor: z.number().int().min(0).default(0),
    }).parse(req.body);
    if (b.promoter_id) await requirePerm('campaigns.assign')(req, reply);
    const url = buildCampaignUrl({ baseUrl: siteUrl, path: b.landing_path, ...b });
    const slugged = new URL(url).searchParams;
    return withTx(db, async (tx) => {
      const promoter = b.promoter_id ? await one<{ code: string }>(tx, `
        SELECT p.code FROM promoters p JOIN users u ON u.id=p.user_id
        WHERE p.id=$1 AND p.status='approved' AND u.status='active' FOR SHARE OF p,u`, [b.promoter_id]) : null;
      if (b.promoter_id && !promoter) throw new AppError(400, 'invalid_promoter', 'Choose an approved partner or affiliate');
      const created = await one<{ id: string }>(tx, `INSERT INTO campaigns(name, objective, channel, country, language, utm_source, utm_medium, utm_campaign, utm_content, utm_term,
        promoter_id, landing_path, starts_on, ends_on, planned_budget_minor, owner_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
        [b.name, b.objective ?? null, b.channel, b.country, b.language, slugged.get('utm_source'), slugged.get('utm_medium'), slugged.get('utm_campaign'),
          slugged.get('utm_content'), slugged.get('utm_term'), b.promoter_id ?? null, b.landing_path, b.starts_on ?? null, b.ends_on ?? null, b.planned_budget_minor, req.user!.id])
        .catch((e) => { if (e.code === '23505') throw new AppError(409, 'duplicate_campaign', 'utm_campaign already used'); throw e; });
      await audit(tx, req.user!.id, 'campaign.create', 'campaign', created!.id, { promoter_id: b.promoter_id ?? null });
      return { id: created!.id, url: promoter ? buildCampaignUrl({ baseUrl: siteUrl, path: b.landing_path, ...b, partner: promoter.code }) : url };
    });
  });
  app.get('/v1/admin/campaigns', perm('campaigns.read'), async () => many(db, `
    SELECT c.*, p.business_name AS assigned_promoter, (SELECT count(*)::int FROM user_attributions a WHERE a.campaign_id = c.id) AS attributed_users,
           (SELECT count(*)::int FROM user_attributions a JOIN users u ON u.id = a.user_id WHERE a.campaign_id = c.id AND u.first_success_at IS NOT NULL) AS activated_users
      FROM campaigns c LEFT JOIN promoters p ON p.id=c.promoter_id ORDER BY c.created_at DESC LIMIT 200`));

  app.get('/v1/admin/campaigns/promoter-options', perm('promoters.read'), async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return campaignPromoterOptions(db);
  });
  app.put('/v1/admin/campaigns/:id/assignment', perm('campaigns.assign'), async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const input = z.object({ expected_promoter_id: z.uuid().nullable(), promoter_id: z.uuid().nullable() }).strict().parse(req.body);
    return assignPromoter(db, req.user!.id, id, input.expected_promoter_id, input.promoter_id);
  });

  app.get('/v1/admin/promoter-scripts', perm('promoter_scripts.manage'), async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return promotionScripts(db, false);
  });
  app.put('/v1/admin/promoter-scripts/:id', perm('promoter_scripts.manage'), async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { version, shared } = z.object({ version: z.number().int().min(1), shared: z.boolean() }).strict().parse(req.body);
    return releasePromotionScript(db, req.user!.id, id, version, shared);
  });

  app.get('/v1/admin/affiliate-campaign-report', perm('growth.read'), async (req, reply) => {
    const day = z.iso.date().refine((value) => value >= '1900-01-01');
    const query = z.object({ from: day, to: day, affiliate: z.uuid().optional() }).strict().refine(({ from, to }) =>
      to >= from && to <= new Date().toISOString().slice(0, 10) && Date.parse(to) - Date.parse(from) <= 365 * 86_400_000,
    'Choose a valid range of at most 366 UTC days ending today or earlier').parse(req.query);
    reply.header('Cache-Control', 'no-store');
    return affiliateCampaignReport(db, query.from, query.to, query.affiliate);
  });

  app.get('/v1/admin/reports', perm('reports.read'), async (req, reply) => {
    const { period, date, format } = z.object({
      period: z.enum(REPORT_PERIODS), date: z.iso.date(), format: z.enum(REPORT_FORMATS).optional(),
    }).strict().parse(req.query);
    const report = await businessReport(db, reportWindow(period, date));
    reply.header('Cache-Control', 'no-store');
    if (!format) return report;
    const file = await exportBusinessReport(report, format);
    return reply.type(file.contentType).header('Content-Disposition', 'attachment; filename="' + file.fileName + '"').send(file.bytes);
  });

  const budgetMonth = z.string().regex(/^(19\d{2}|20\d{2})-(0[1-9]|1[0-2])$/);
  const budgetCategory = z.enum(BUDGET_CATEGORIES);
  const budgetAmount = z.number().int().min(0).max(1_000_000_000_000);

  app.get('/v1/admin/marketing-budget', perm('budget.read'), async (req, reply) => {
    const { month, page } = z.object({ month: budgetMonth, page: z.coerce.number().int().min(1).max(100_000).default(1) }).parse(req.query);
    reply.header('Cache-Control', 'no-store');
    return marketingBudget(db, month, page);
  });
  app.get('/v1/admin/marketing-budget/options', perm('expenses.manage'), async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return expenseOptions(db);
  });
  app.post('/v1/admin/marketing-expenses', perm('expenses.manage'), async (req, reply) => {
    const body = z.object({
      id: z.uuid(),
      expense_date: z.iso.date().refine((day) => day >= '1900-01-01' && day <= new Date().toISOString().slice(0, 10)),
      category: budgetCategory, amount_minor: budgetAmount.min(1), description: z.string().trim().min(1).max(240),
      campaign_id: z.uuid().optional(), partner_id: z.uuid().optional(),
    }).strict().parse(req.body);
    const result = await recordMarketingExpense(db, req.user!.id, body);
    return reply.code(result.recorded ? 201 : 200).send(result);
  });
  app.put('/v1/admin/marketing-budget/:month/:category', perm('budget.manage'), async (req) => {
    const { month, category } = z.object({ month: budgetMonth, category: budgetCategory }).parse(req.params);
    const { planned_minor } = z.object({ planned_minor: budgetAmount }).strict().parse(req.body);
    return saveMarketingAllocation(db, req.user!.id, month, category, planned_minor);
  });

  app.get('/v1/admin/growth', perm('growth.read'), async (req, reply) => {
    const day = z.iso.date().refine((value) => value >= '1900-01-01');
    const query = z.object({
      from: day, to: day,
      platform: z.enum(['android', 'ios', 'web', 'unknown']).optional(),
      channel: z.string().trim().min(1).max(64).optional(), partner: z.uuid().optional(),
      currency: z.string().regex(/^[A-Z]{3}$/).default('INR'),
    }).refine((value) => {
      const span = Date.parse(value.to) - Date.parse(value.from);
      return span >= 0 && span <= 365 * 86_400_000 && value.to <= new Date().toISOString().slice(0, 10);
    }, 'Choose a valid range of at most 366 UTC days ending today or earlier').parse(req.query);
    reply.header('Cache-Control', 'no-store');
    return growthReport(db, query);
  });

  app.get('/v1/admin/overview', perm('revenue.read'), async () => {
    const r = await one<Record<string, number>>(db, `SELECT
      (SELECT count(*)::int FROM users) AS users,
      (SELECT count(*)::int FROM users WHERE first_success_at IS NOT NULL) AS activated_users,
      (SELECT count(*)::int FROM user_attributions WHERE source = 'unattributed' OR confidence = 'unavailable') AS unattributed_users,
      (SELECT coalesce(sum(net_minor),0)::bigint FROM purchase_transactions WHERE environment = 'production') AS net_revenue_minor,
      (SELECT coalesce(sum(CASE WHEN period_months = 12 THEN net_minor / 12 ELSE net_minor END),0)::bigint FROM purchase_transactions t
         WHERE environment = 'production' AND kind IN ('initial','renewal') AND occurred_at >= now() - (CASE WHEN period_months = 12 THEN interval '1 year' ELSE interval '1 month' END)) AS mrr_net_minor`);
    return {
      ...r,
      sources: {
        users: 'verified (database)', net_revenue_minor: 'verified (store webhooks, production only)', mrr_net_minor: 'derived: yearly ÷ 12',
        ad_revenue: 'unavailable: AdMob reporting not connected', downloads: 'unavailable: Play Console / App Store Connect not connected',
      },
    };
  });

  app.post('/v1/admin/simulate', perm('revenue.read'), async (req) => {
    const n = z.number().min(0);
    const input = z.object({
      monthlyActiveUsers: n.int(), paidConversionPct: n.max(100), yearlyShareOfPaidPct: n.max(100), monthlyPriceMinor: n.int(), yearlyPriceMinor: n.int(),
      adRevenuePerFreeMauMinor: n.int(), monthlyChurnPct: n.max(100), refundRatePct: n.max(100), platformFeePct: n.max(100), gstPct: n.max(100),
      aiCostPerPaidUserMinor: n.int(), infraMonthlyMinor: n.int(), marketingMonthlyMinor: n.int(), staffMonthlyMinor: n.int(),
      promoterCommissionPct: n.max(100), newPayingUsersPerMonth: n.int(),
    }).parse(req.body) as SimInput;
    return {
      label: 'HYPOTHETICAL ESTIMATE — not a forecast of actual results',
      base: simulate(input), conservative: scenario(input, 'conservative'), moderate: scenario(input, 'moderate'), optimistic: scenario(input, 'optimistic'),
    };
  });

  app.get('/v1/admin/audit', perm('audit.read'), async (req) => {
    const q = z.object({ entity: z.string().max(40).optional(), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
    return many(db, `SELECT * FROM audit_logs WHERE ($1::text IS NULL OR entity = $1) ORDER BY id DESC LIMIT 100 OFFSET $2`, [q.entity ?? null, (q.page - 1) * 100]);
  });

  /* -------------------------------- Support -------------------------------- */
  app.post('/v1/support/tickets', { config: { rateLimit: { max: 5, timeWindow: '10 minutes' } } }, async (req) => {
    const b = z.object({
      category: z.enum(['bug', 'subscription', 'refund', 'account', 'feature', 'partner', 'other']),
      description: z.string().min(10).max(5000), contact_email: z.string().email().optional(),
    }).parse(req.body);
    if (/\b(?:\d[ -]?){13,19}\b/.test(b.description)) throw new AppError(400, 'sensitive_data', 'Please remove card or account numbers. We never need them.');
    let userId: string | null = null;
    if (req.headers.authorization) { await auth(req); userId = req.user!.id; }
    const row = await withTx(db, async (tx) => {
      if (userId) await lockActiveAccount(tx, userId);
      return one<{ id: number }>(tx, 'INSERT INTO support_tickets(user_id, contact_email, category, description) VALUES ($1,$2,$3,$4) RETURNING id',
        [userId, b.contact_email ?? null, b.category, b.description]);
    });
    return { ticket_id: row!.id };
  });
  app.get('/v1/admin/support/tickets', perm('support.read'), async (req) => {
    const q = z.object({ status: z.enum(['open', 'in_progress', 'waiting_for_customer', 'resolved', 'closed']).optional(), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
    return many(db, `SELECT * FROM support_tickets WHERE ($1::text IS NULL OR status = $1) ORDER BY id DESC LIMIT 50 OFFSET $2`, [q.status ?? null, (q.page - 1) * 50]);
  });
  app.patch('/v1/admin/support/tickets/:id', perm('support.manage'), async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ status: z.enum(['open', 'in_progress', 'waiting_for_customer', 'resolved', 'closed']).optional(),
      priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(), assigned_to: z.string().uuid().optional(), resolution_notes: z.string().max(5000).optional() }).parse(req.body);
    const r = await db.query(`UPDATE support_tickets SET status = coalesce($2,status), priority = coalesce($3,priority), assigned_to = coalesce($4,assigned_to),
      resolution_notes = coalesce($5,resolution_notes), updated_at = now() WHERE id = $1`, [id, b.status ?? null, b.priority ?? null, b.assigned_to ?? null, b.resolution_notes ?? null]);
    if (!r.rowCount) throw new AppError(404, 'not_found', 'Ticket not found');
    await audit(db, req.user!.id, 'ticket.update', 'support_ticket', String(id), b);
    return { ok: true };
  });

  return app;
}
