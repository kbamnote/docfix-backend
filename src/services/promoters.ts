import { one, many, withTx, type Db } from '../db/pool.js';
import { generateCode } from '../domain/referral.js';
import { lockActiveAccount } from './account.js';
import { AppError, audit } from './core.js';

export interface PromoterRegistration {
  kind: 'partner' | 'affiliate';
  business_name: string; owner_name: string; category: string;
  city: string; state: string; country?: string; address?: string; gstin?: string; channel_url?: string;
}

const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

export async function registerPromoter(db: Db, userId: string, r: PromoterRegistration) {
  if (r.gstin && !GSTIN.test(r.gstin)) throw new AppError(400, 'bad_gstin', 'GSTIN format is invalid');
  return withTx(db, async (tx) => {
    await lockActiveAccount(tx, userId);
    if (await one(tx, 'SELECT 1 FROM promoters WHERE user_id = $1', [userId])) throw new AppError(409, 'exists', 'You have already registered');
    let row: { id: string; code: string } | null = null;
    for (let i = 0; i < 5 && !row; i++) {
      row = await one(tx,
        `INSERT INTO promoters(kind, user_id, code, business_name, owner_name, category, city, state, country, address, gstin, channel_url)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (code) DO NOTHING RETURNING id, code`,
        [r.kind, userId, (r.kind === 'partner' ? 'P' : 'A') + generateCode(6), r.business_name, r.owner_name, r.category, r.city, r.state,
          r.country ?? 'IN', r.address ?? null, r.gstin ?? null, r.channel_url ?? null]);
    }
    await audit(tx, userId, 'promoter.register', 'promoter', row!.id, { kind: r.kind });
    return row!;
  });
}

export async function setPromoterStatus(db: Db, actorId: string, promoterId: string, status: 'approved' | 'rejected' | 'suspended') {
  return withTx(db, async (tx) => {
    const p = await one<{ status: string; user_id: string; kind: string }>(tx, 'SELECT status, user_id, kind FROM promoters WHERE id = $1 FOR UPDATE', [promoterId]);
    if (!p) throw new AppError(404, 'not_found', 'Promoter not found');
    if (status === 'approved') await lockActiveAccount(tx, p.user_id);
    await tx.query(`UPDATE promoters SET status = $2, approved_by = CASE WHEN $2 = 'approved' THEN $3::uuid ELSE approved_by END,
                      approved_at = CASE WHEN $2 = 'approved' THEN now() ELSE approved_at END WHERE id = $1`, [promoterId, status, actorId]);
    if (status === 'approved') await tx.query(`INSERT INTO user_roles(user_id, role) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [p.user_id, p.kind]);
    else await tx.query(`DELETE FROM user_roles WHERE user_id = $1 AND role = $2`, [p.user_id, p.kind]);
    await audit(tx, actorId, `promoter.${status}`, 'promoter', promoterId, { from: p.status });
  });
}

export interface ProgramInput { percent_bps: number; recurring: boolean; recurring_months?: number | null; fixed_per_activation_minor: number; valid_from?: string; valid_to?: string }

/** Programs start as drafts; a separate approval step activates them. */
export async function createProgram(db: Db, actorId: string, promoterId: string, p: ProgramInput) {
  const row = await one<{ id: string }>(db,
    `INSERT INTO commission_programs(promoter_id, percent_bps, recurring, recurring_months, fixed_per_activation_minor, valid_from, valid_to, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [promoterId, p.percent_bps, p.recurring, p.recurring_months ?? null, p.fixed_per_activation_minor, p.valid_from ?? null, p.valid_to ?? null, actorId]);
  await audit(db, actorId, 'program.create', 'commission_program', row!.id, p as unknown as object);
  return row!;
}

export async function approveProgram(db: Db, actorId: string, programId: string) {
  return withTx(db, async (tx) => {
    const p = await one<{ status: string; promoter_id: string; created_by: string }>(tx, 'SELECT status, promoter_id, created_by FROM commission_programs WHERE id = $1 FOR UPDATE', [programId]);
    if (!p) throw new AppError(404, 'not_found', 'Program not found');
    if (p.status !== 'draft') throw new AppError(409, 'bad_state', `Program is ${p.status}`);
    await tx.query(`UPDATE commission_programs SET status = 'ended', valid_to = coalesce(valid_to, now()) WHERE promoter_id = $1 AND status = 'active'`, [p.promoter_id]);
    await tx.query(`UPDATE commission_programs SET status = 'active', approved_by = $2, valid_from = coalesce(valid_from, now()) WHERE id = $1`, [programId, actorId]);
    await audit(tx, actorId, 'program.approve', 'commission_program', programId);
  });
}

/** A promoter's own dashboard. Aggregates only: no customer identities are exposed to promoters. */
export async function promoterDashboard(db: Db, promoterId: string) {
  const p = await one(db, 'SELECT id, kind, code, business_name, status, city FROM promoters WHERE id = $1', [promoterId]);
  const stats = await one<Record<string, number>>(db, `
    SELECT
      (SELECT count(*)::int FROM user_attributions WHERE promoter_id = $1) AS referred_users,
      (SELECT count(*)::int FROM user_attributions WHERE promoter_id = $1 AND confidence = 'confirmed') AS referred_confirmed,
      (SELECT count(*)::int FROM promoter_activations WHERE promoter_id = $1) AS verified_activations,
      (SELECT count(DISTINCT t.user_id)::int FROM purchase_transactions t JOIN user_attributions a ON a.user_id = t.user_id
         WHERE a.promoter_id = $1 AND t.kind IN ('initial','one_time') AND t.environment = 'production') AS paid_subscribers,
      (SELECT count(*)::int FROM landing_events l JOIN promoters p ON p.code = l.code WHERE p.id = $1 AND l.event = 'scan') AS qr_scans,
      (SELECT count(*)::int FROM landing_events l JOIN promoters p ON p.code = l.code WHERE p.id = $1 AND l.event = 'store_redirect') AS store_redirects`, [promoterId]);
  const money = await many<{ status: string; total: number }>(db,
    `SELECT status, coalesce(sum(amount_minor),0)::bigint AS total FROM commission_ledger WHERE promoter_id = $1 GROUP BY status`, [promoterId]);
  const by = Object.fromEntries(money.map((m) => [m.status, m.total]));
  return {
    promoter: p, ...stats,
    commissions_minor: {
      pending: (by.pending ?? 0) + (by.under_review ?? 0), approved: by.approved ?? 0, paid: by.paid ?? 0, reversed: by.reversed ?? 0,
    },
    attribution_note: 'Installs are counted only when attribution is confirmed (install referrer/deep link) or the customer entered your code. Some installs cannot be attributed.',
  };
}
