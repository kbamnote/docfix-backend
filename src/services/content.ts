import { createRequire } from 'node:module';
import { many, one, withTx, type Db } from '../db/pool.js';
import { checkClaims, type ProductFacts } from '../domain/claimCheck.js';
import { AppError, audit } from './core.js';
import { generate, type Fetch } from './ai.js';
import type { Role } from '../domain/rbac.js';

const require = createRequire(import.meta.url);
export const FACTS = require('../domain/productFacts.json') as { planned: ProductFacts['planned']; live: (ProductFacts['live'][number] & { category: string })[] };

export const FORMATS = ['reel_script', 'shorts_script', 'facebook_video_script', 'youtube_long_script', 'caption', 'hook_variations', 'video_title_description',
  'blog_article', 'tutorial', 'email', 'whatsapp', 'telegram', 'ad_copy', 'push_notification', 'landing_page', 'app_store_text', 'influencer_script'] as const;
export const STYLES = ['educational', 'problem_solving', 'professional', 'conversational', 'emotional', 'humorous', 'product_demo', 'comparison', 'step_by_step'] as const;
export const DURATIONS = [15, 30, 45, 60, 90, 180, 300] as const;
export const LANGS: Record<string, string> = { en: 'English', hi: 'Hindi (Devanagari)', mr: 'Marathi (Devanagari)', hinglish: 'Hinglish (Hindi in Latin script mixed with English)' };

export interface GenerateSpec {
  format: (typeof FORMATS)[number]; platform: string; language: string; tool_slugs: string[]; audience: string; objective: string;
  style: (typeof STYLES)[number]; duration_s?: number; country?: string; campaign_utm?: string;
}

const appLive = () => !!(process.env.ANDROID_PACKAGE || process.env.IOS_APP_ID);

export function buildPrompt(spec: GenerateSpec, siteUrl: string) {
  const tools = spec.tool_slugs.map((s) => FACTS.live.find((t) => t.slug === s));
  if (tools.some((t) => !t)) throw new AppError(400, 'unknown_or_unavailable_tool', 'Only live tools can be promoted. Pick tools from the list.');
  const facts = tools.map((t) => `TOOL: ${t!.name}\nURL: ${siteUrl}/${t!.slug}\nWHAT IT DOES: ${t!.description}\n${t!.steps.map((s, i) => `STEP ${i + 1}: ${s}`).join('\n')}`).join('\n\n');
  const system = [
    'You write marketing copy for DocFix AI, a document and photo utility by Mr Print World Pvt Ltd (India).',
    'Use ONLY the verified facts below. Do not mention any feature, tool, number, price, rating or partner that is not in these facts.',
    'Rules: no guarantees of acceptance or selection; no claim of government affiliation; no testimonials, quotes or reviews; no user/download counts;',
    'no "best/#1" claims; no fake urgency or countdowns. Website tools are free and run in the browser (files are not uploaded).',
    appLive() ? 'The mobile app is available in the stores.' : 'The mobile app is NOT available yet: send people to the website URL, never to an app store.',
    'Respond with a single JSON object: {"title": string, "body": string, "hashtags": string[]} and nothing else.',
    '', 'VERIFIED FACTS:', facts,
  ].join('\n');
  const user = [
    `Format: ${spec.format}`, `Platform: ${spec.platform}`, `Language: ${LANGS[spec.language] ?? spec.language}`, `Audience: ${spec.audience}`,
    `Objective: ${spec.objective}`, `Style: ${spec.style}`, spec.duration_s ? `Video duration: ${spec.duration_s} seconds (write timed scene lines like [0-3s])` : '',
    spec.country ? `Country: ${spec.country}` : '', spec.campaign_utm ? `Campaign tag: ${spec.campaign_utm}` : '',
  ].filter(Boolean).join('\n');
  return { system, user };
}

export function parseModelJson(text: string): { title: string; body: string; hashtags: string[] } {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  let o: Record<string, unknown>;
  try { o = JSON.parse(cleaned.slice(start, end + 1)); } catch { throw new AppError(502, 'bad_ai_output', 'The AI reply was not valid JSON. Try again.'); }
  if (typeof o.title !== 'string' || typeof o.body !== 'string') throw new AppError(502, 'bad_ai_output', 'The AI reply was missing title/body');
  const tags = Array.isArray(o.hashtags) ? o.hashtags.filter((h): h is string => typeof h === 'string').map((h) => h.replace(/^#/, '').slice(0, 40)).slice(0, 15) : [];
  return { title: o.title.slice(0, 200), body: o.body.slice(0, 20000), hashtags: tags };
}

const issuesFor = (title: string, body: string, hashtags: string[]) => checkClaims(`${title}\n${body}\n${hashtags.join(' ')}`, FACTS, { appLive: appLive() });

export async function generateContent(db: Db, actorId: string, spec: GenerateSpec, siteUrl: string, f?: Fetch) {
  const { system, user } = buildPrompt(spec, siteUrl);
  const r = await generate(db, { purpose: 'content_studio', capability: 'text', system, user, actorId }, f);
  const out = parseModelJson(r.text);
  const issues = issuesFor(out.title, out.body, out.hashtags);
  const row = await one<{ id: string }>(db,
    `INSERT INTO content_items(format, platform, language, tool_slugs, objective, style, duration_s, title, body, hashtags, source, provider_id, claim_issues, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'ai',$11,$12,$13) RETURNING id`,
    [spec.format, spec.platform, spec.language, spec.tool_slugs, spec.objective, spec.style, spec.duration_s ?? null, out.title, out.body, out.hashtags,
      r.providerId, JSON.stringify(issues), actorId]);
  await audit(db, actorId, 'content.generate', 'content', row!.id, { provider: r.providerId, cost_millipaise: r.costMillipaise, issues: issues.length });
  return { id: row!.id, ...out, claim_issues: issues, provider_id: r.providerId, cost_millipaise: r.costMillipaise };
}

export async function createManual(db: Db, actorId: string, d: { format: string; platform: string; language: string; tool_slugs: string[]; title: string; body: string; hashtags: string[] }) {
  if (d.tool_slugs.some((s) => !FACTS.live.some((t) => t.slug === s))) throw new AppError(400, 'unknown_or_unavailable_tool', 'Only live tools can be promoted');
  const issues = issuesFor(d.title, d.body, d.hashtags);
  const row = await one<{ id: string }>(db,
    `INSERT INTO content_items(format, platform, language, tool_slugs, title, body, hashtags, source, claim_issues, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'human',$8,$9) RETURNING id`, [d.format, d.platform, d.language, d.tool_slugs, d.title, d.body, d.hashtags, JSON.stringify(issues), actorId]);
  await audit(db, actorId, 'content.create', 'content', row!.id);
  return { id: row!.id, claim_issues: issues };
}

/** Edits keep the previous version; an edit to approved content sends it back to draft. */
export async function editContent(db: Db, actorId: string, id: string, d: { title: string; body: string; hashtags: string[] }) {
  return withTx(db, async (tx) => {
    const c = await one<{ title: string; body: string; hashtags: string[]; version: number; status: string }>(tx, 'SELECT title, body, hashtags, version, status FROM content_items WHERE id = $1 FOR UPDATE', [id]);
    if (!c) throw new AppError(404, 'not_found', 'Content not found');
    if (c.status === 'archived') throw new AppError(409, 'archived', 'Archived content cannot be edited');
    await tx.query('INSERT INTO content_revisions(content_id, version, title, body, hashtags, edited_by) VALUES ($1,$2,$3,$4,$5,$6)', [id, c.version, c.title, c.body, c.hashtags, actorId]);
    const issues = issuesFor(d.title, d.body, d.hashtags);
    await tx.query(`UPDATE content_items SET title=$2, body=$3, hashtags=$4, claim_issues=$5, version=version+1, status='draft', reviewed_by=NULL, updated_at=now() WHERE id=$1`,
      [id, d.title, d.body, d.hashtags, JSON.stringify(issues)]);
    await audit(tx, actorId, 'content.edit', 'content', id, { from_version: c.version, issues: issues.length, was: c.status });
    return { version: c.version + 1, claim_issues: issues };
  });
}

export async function submitContent(db: Db, actorId: string, id: string) {
  const c = await one<{ status: string; claim_issues: unknown[] }>(db, 'SELECT status, claim_issues FROM content_items WHERE id = $1', [id]);
  if (!c) throw new AppError(404, 'not_found', 'Content not found');
  if (c.status !== 'draft') throw new AppError(409, 'bad_state', `Content is ${c.status}`);
  if (c.claim_issues.length) throw new AppError(409, 'claim_issues', 'Fix the flagged claims before sending for approval');
  await db.query(`UPDATE content_items SET status='pending_approval', updated_at=now() WHERE id=$1`, [id]);
  await audit(db, actorId, 'content.submit', 'content', id);
}

/** Reviewer must differ from the author unless the reviewer is a super admin (small-team allowance, audited). */
export async function reviewContent(db: Db, actor: { id: string; roles: Role[] }, id: string, decision: 'approve' | 'reject', note?: string) {
  return withTx(db, async (tx) => {
    const c = await one<{ status: string; claim_issues: unknown[]; created_by: string }>(tx, 'SELECT status, claim_issues, created_by FROM content_items WHERE id = $1 FOR UPDATE', [id]);
    if (!c) throw new AppError(404, 'not_found', 'Content not found');
    if (c.status !== 'pending_approval') throw new AppError(409, 'bad_state', `Content is ${c.status}`);
    if (decision === 'approve' && c.claim_issues.length) throw new AppError(409, 'claim_issues', 'Content with flagged claims cannot be approved');
    if (c.created_by === actor.id && !actor.roles.includes('super_admin')) throw new AppError(403, 'self_review', 'Someone else must review your content');
    await tx.query(`UPDATE content_items SET status=$2, reviewed_by=$3, review_note=$4, updated_at=now() WHERE id=$1`,
      [id, decision === 'approve' ? 'approved' : 'rejected', actor.id, note ?? null]);
    await audit(tx, actor.id, `content.${decision}`, 'content', id, { self: c.created_by === actor.id, note });
  });
}

export async function listContent(db: Db, status?: string, page = 1) {
  return many(db, `SELECT id, format, platform, language, tool_slugs, title, body, hashtags, source, provider_id, seed_key IS NOT NULL AS seeded,
    EXISTS (SELECT 1 FROM content_publications p WHERE p.content_id = content_items.id) AS has_publications,
    claim_issues, status, version, created_by, reviewed_by, review_note, created_at, updated_at
    FROM content_items WHERE ($1::text IS NULL OR status = $1) ORDER BY updated_at DESC, id DESC LIMIT 50 OFFSET $2`, [status ?? null, (page - 1) * 50]);
}
