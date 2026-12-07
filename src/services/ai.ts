import { many, one, type Db } from '../db/pool.js';
import { costMillipaise, estimateInputTokens, withinBudget } from '../domain/aiCost.js';
import { AppError, audit, setting } from './core.js';

export interface ProviderRow {
  id: string; kind: 'anthropic' | 'openai' | 'mock'; model: string; api_key_env: string | null; capabilities: string[];
  input_paise_per_mtok: number; output_paise_per_mtok: number; priority: number; tier: string; enabled: boolean;
  daily_budget_minor: number; monthly_budget_minor: number; max_output_tokens: number; timeout_ms: number;
}
export interface AiGlobal { emergency_stop: boolean; daily_cap_minor: number; monthly_cap_minor: number }
export interface Completion { text: string; inputTokens: number; outputTokens: number }
export type Fetch = typeof fetch;

/**
 * Provider adapters. Only the server ever holds API keys (read from env at call time, never stored or returned).
 * `mock` is refused in production; it exists so the studio can be demonstrated and tested without spending money.
 */
export async function callProvider(p: ProviderRow, system: string, user: string, f: Fetch, signal: AbortSignal): Promise<Completion> {
  if (p.kind === 'mock') {
    if (process.env.NODE_ENV === 'production') throw new Error('mock provider is disabled in production');
    return mockCompletion(system, user);
  }
  const key = p.api_key_env ? process.env[p.api_key_env] : undefined;
  if (!key) throw new Error(`missing API key (${p.api_key_env ?? 'no env name'})`);
  if (p.kind === 'anthropic') {
    const r = await f('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: p.model, max_tokens: p.max_output_tokens, system, messages: [{ role: 'user', content: user }] }),
    });
    const j = (await r.json().catch(() => ({}))) as { content?: { type: string; text?: string }[]; usage?: { input_tokens?: number; output_tokens?: number }; error?: { message?: string } };
    if (!r.ok) throw new Error(`anthropic ${r.status}: ${j.error?.message ?? 'error'}`);
    return { text: (j.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join(''), inputTokens: j.usage?.input_tokens ?? 0, outputTokens: j.usage?.output_tokens ?? 0 };
  }
  const r = await f('https://api.openai.com/v1/chat/completions', {
    method: 'POST', signal,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: p.model, max_completion_tokens: p.max_output_tokens, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
  });
  const j = (await r.json().catch(() => ({}))) as { choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number }; error?: { message?: string } };
  if (!r.ok) throw new Error(`openai ${r.status}: ${j.error?.message ?? 'error'}`);
  return { text: j.choices?.[0]?.message?.content ?? '', inputTokens: j.usage?.prompt_tokens ?? 0, outputTokens: j.usage?.completion_tokens ?? 0 };
}

/** Deterministic placeholder output, clearly marked, built only from the facts in the prompt. */
function mockCompletion(system: string, user: string): Completion {
  const tool = /TOOL: ([^\n]+)/.exec(system)?.[1] ?? 'DocFix AI tool';
  const step = /STEP 1: ([^\n]+)/.exec(system)?.[1] ?? 'Open the tool.';
  const body = `[MOCK DRAFT – not AI generated] Need help with ${tool}? ${step} Then download your file. Free in your browser at docfix.ai.`;
  return { text: JSON.stringify({ title: `[MOCK] ${tool}`, body, hashtags: ['docfix'] }), inputTokens: estimateInputTokens(system + user), outputTokens: Math.ceil(body.length / 3) };
}

async function spend(db: Db, providerId: string | null, since: 'day' | 'month') {
  const r = await one<{ s: number }>(db,
    `SELECT coalesce(sum(cost_millipaise),0)::bigint AS s FROM ai_usage WHERE created_at >= date_trunc('${since}', now()) AND ($1::text IS NULL OR provider_id = $1)`, [providerId]);
  return r!.s;
}

export interface GenerateInput { purpose: string; capability: string; system: string; user: string; actorId: string | null }
export interface GenerateResult extends Completion { providerId: string; costMillipaise: number; tried: { id: string; skipped?: string; error?: string }[] }

/**
 * Routes to the cheapest-priority enabled provider with the capability, enforcing (before each call):
 * emergency stop, global daily/monthly caps, provider daily/monthly budgets, and a key being configured.
 * Falls back to the next provider on error. Every attempt is metered in ai_usage.
 */
export async function generate(db: Db, g: GenerateInput, f: Fetch = fetch): Promise<GenerateResult> {
  const global = await setting<AiGlobal>(db, 'ai_global');
  if (global.emergency_stop) throw new AppError(503, 'ai_stopped', 'AI features are paused by an administrator (emergency stop)');
  const providers = await many<ProviderRow>(db, 'SELECT * FROM ai_providers WHERE enabled AND $1 = ANY(capabilities) ORDER BY priority, id', [g.capability]);
  if (!providers.length) throw new AppError(503, 'no_ai_provider', 'No AI provider is enabled for this task. Configure one in AI Provider Management.');
  const [gDay, gMonth] = [await spend(db, null, 'day'), await spend(db, null, 'month')];
  const tried: GenerateResult['tried'] = [];

  for (const p of providers) {
    const est = costMillipaise(estimateInputTokens(g.system + g.user), p.max_output_tokens, p.input_paise_per_mtok, p.output_paise_per_mtok);
    if (!withinBudget({ spentMillipaise: gDay, budgetMinor: global.daily_cap_minor }, est) || !withinBudget({ spentMillipaise: gMonth, budgetMinor: global.monthly_cap_minor }, est)) {
      throw new AppError(429, 'ai_global_budget', 'The overall AI spending limit has been reached for this period');
    }
    const [pDay, pMonth] = [await spend(db, p.id, 'day'), await spend(db, p.id, 'month')];
    if (!withinBudget({ spentMillipaise: pDay, budgetMinor: p.daily_budget_minor }, est) || !withinBudget({ spentMillipaise: pMonth, budgetMinor: p.monthly_budget_minor }, est)) {
      tried.push({ id: p.id, skipped: 'budget' });
      continue;
    }
    if (p.kind !== 'mock' && !(p.api_key_env && process.env[p.api_key_env])) { tried.push({ id: p.id, skipped: 'missing_key' }); continue; }

    const t0 = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), p.timeout_ms);
    try {
      const c = await callProvider(p, g.system, g.user, f, ac.signal);
      const cost = costMillipaise(c.inputTokens, c.outputTokens, p.input_paise_per_mtok, p.output_paise_per_mtok);
      await db.query(`INSERT INTO ai_usage(provider_id, purpose, actor_id, input_tokens, output_tokens, cost_millipaise, ok, latency_ms) VALUES ($1,$2,$3,$4,$5,$6,true,$7)`,
        [p.id, g.purpose, g.actorId, c.inputTokens, c.outputTokens, cost, Date.now() - t0]);
      return { ...c, providerId: p.id, costMillipaise: cost, tried };
    } catch (e) {
      const msg = (e as Error).name === 'AbortError' ? 'timeout' : (e as Error).message.slice(0, 200);
      await db.query(`INSERT INTO ai_usage(provider_id, purpose, actor_id, ok, error, latency_ms) VALUES ($1,$2,$3,false,$4,$5)`, [p.id, g.purpose, g.actorId, msg, Date.now() - t0]);
      tried.push({ id: p.id, error: msg });
    } finally { clearTimeout(timer); }
  }
  throw new AppError(503, 'ai_unavailable', `No provider could complete the request: ${tried.map((t) => `${t.id} (${t.skipped ?? t.error})`).join(', ')}`);
}

export async function usageSummary(db: Db) {
  const rows = await many(db, `SELECT p.id, p.kind, p.model, p.enabled, p.priority, p.tier, p.daily_budget_minor, p.monthly_budget_minor,
      p.input_paise_per_mtok, p.output_paise_per_mtok, p.api_key_env, p.capabilities, p.max_output_tokens, p.timeout_ms,
      coalesce(sum(u.cost_millipaise) FILTER (WHERE u.created_at >= date_trunc('day', now())),0)::bigint AS today_millipaise,
      coalesce(sum(u.cost_millipaise) FILTER (WHERE u.created_at >= date_trunc('month', now())),0)::bigint AS month_millipaise,
      count(u.*) FILTER (WHERE u.created_at >= date_trunc('month', now()))::int AS month_calls,
      count(u.*) FILTER (WHERE u.created_at >= date_trunc('month', now()) AND NOT u.ok)::int AS month_failures
    FROM ai_providers p LEFT JOIN ai_usage u ON u.provider_id = p.id GROUP BY p.id ORDER BY p.priority, p.id`);
  return rows.map((r) => ({ ...r, key_configured: r.kind === 'mock' ? true : !!(r.api_key_env && process.env[r.api_key_env as string]) }));
}

export interface ProviderUpdate {
  enabled?: boolean; model?: string; priority?: number; tier?: string; input_paise_per_mtok?: number; output_paise_per_mtok?: number;
  daily_budget_minor?: number; monthly_budget_minor?: number; max_output_tokens?: number; timeout_ms?: number; api_key_env?: string;
}
export async function updateProvider(db: Db, actorId: string, id: string, u: ProviderUpdate) {
  const cur = await one<ProviderRow>(db, 'SELECT * FROM ai_providers WHERE id = $1', [id]);
  if (!cur) throw new AppError(404, 'not_found', 'Provider not found');
  const next = { ...cur, ...u };
  if (next.enabled && next.kind !== 'mock' && (next.input_paise_per_mtok === 0 || next.output_paise_per_mtok === 0)) {
    throw new AppError(400, 'prices_required', "Enter the provider's current token prices before enabling it, so spend can be enforced");
  }
  if (next.enabled && next.kind === 'mock' && process.env.NODE_ENV === 'production') throw new AppError(400, 'mock_in_production', 'The mock provider cannot be enabled in production');
  await db.query(`UPDATE ai_providers SET enabled=$2, model=$3, priority=$4, tier=$5, input_paise_per_mtok=$6, output_paise_per_mtok=$7, daily_budget_minor=$8,
      monthly_budget_minor=$9, max_output_tokens=$10, timeout_ms=$11, api_key_env=$12, updated_at=now() WHERE id=$1`,
    [id, next.enabled, next.model, next.priority, next.tier, next.input_paise_per_mtok, next.output_paise_per_mtok, next.daily_budget_minor,
      next.monthly_budget_minor, next.max_output_tokens, next.timeout_ms, next.api_key_env]);
  await audit(db, actorId, 'ai.provider_update', 'ai_provider', id, u);
}

export async function createMockProvider(db: Db) {
  await db.query(`INSERT INTO ai_providers(id, kind, model, input_paise_per_mtok, output_paise_per_mtok, priority, tier, enabled, daily_budget_minor, monthly_budget_minor)
    VALUES ('mock','mock','mock-1',0,0,1000,'economy',false,100,1000) ON CONFLICT (id) DO NOTHING`);
}
