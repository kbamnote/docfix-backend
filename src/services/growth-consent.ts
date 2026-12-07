import { one, withTx, type Db } from '../db/pool.js';
import { lockActiveAccount } from './account.js';
import { audit } from './core.js';

export async function getGrowthConsent(db: Db, userId: string) {
  return await one<{ enabled: boolean; updated_at: Date }>(db,
    'SELECT enabled,updated_at FROM growth_analytics_consent WHERE user_id=$1', [userId])
    ?? { enabled: false, updated_at: null };
}

export async function saveGrowthConsent(db: Db, userId: string, enabled: boolean) {
  return withTx(db, async (tx) => {
    await lockActiveAccount(tx, userId);
    const changed = await tx.query(`INSERT INTO growth_analytics_consent(user_id,enabled) VALUES ($1,$2)
      ON CONFLICT (user_id) DO UPDATE SET enabled=EXCLUDED.enabled,updated_at=now()
      WHERE growth_analytics_consent.enabled<>EXCLUDED.enabled`, [userId, enabled]);
    if (!enabled) await tx.query('DELETE FROM growth_daily_activity WHERE user_id=$1', [userId]);
    if (changed.rowCount) await audit(tx, userId, 'analytics.consent_changed', 'user', userId, { enabled });
    return { enabled };
  });
}
