import type { Queryable } from '../db/pool.js';
import { one } from '../db/pool.js';

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

export async function audit(q: Queryable, actorId: string | null, action: string, entity: string, entityId: string | null, details: object = {}) {
  await q.query('INSERT INTO audit_logs(actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,$4,$5)', [actorId, action, entity, entityId, details]);
}

export async function setting<T>(q: Queryable, key: string): Promise<T> {
  const r = await one<{ value: T }>(q, 'SELECT value FROM app_settings WHERE key = $1', [key]);
  if (!r) throw new AppError(500, 'missing_setting', `Setting ${key} is not configured`);
  return r.value;
}

export const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
