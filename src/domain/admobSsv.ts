import { createPublicKey, createVerify, type KeyObject } from 'node:crypto';

/**
 * AdMob rewarded-ad Server-Side Verification (SSV).
 * Google calls our callback URL with query params; `signature` and `key_id` are always the last two.
 * The signed message is the query string up to (excluding) "&signature=". Signature: ECDSA P-256 / SHA-256, DER, base64url.
 * Public keys: https://www.gstatic.com/admob/reward/verifier-keys.json  ({ keys: [{ keyId, pem, base64 }] }).
 */
export const ADMOB_KEYS_URL = 'https://www.gstatic.com/admob/reward/verifier-keys.json';

export type KeyFetcher = () => Promise<Map<string, KeyObject>>;

let cache: { at: number; keys: Map<string, KeyObject> } | null = null;
export const fetchGoogleKeys: KeyFetcher = async () => {
  if (cache && Date.now() - cache.at < 6 * 3600_000) return cache.keys;
  const res = await fetch(ADMOB_KEYS_URL);
  if (!res.ok) throw new Error(`AdMob key fetch failed: ${res.status}`);
  const json = (await res.json()) as { keys: { keyId: number | string; pem: string }[] };
  const keys = new Map(json.keys.map((k) => [String(k.keyId), createPublicKey(k.pem)]));
  cache = { at: Date.now(), keys };
  return keys;
};

export interface SsvPayload {
  adNetwork: string; adUnit: string; rewardAmount: number; rewardItem: string;
  timestamp: number; transactionId: string; userId: string; customData?: string;
}

export async function verifySsv(rawQuery: string, getKeys: KeyFetcher): Promise<SsvPayload> {
  const q = rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery;
  const sigIdx = q.indexOf('&signature=');
  if (sigIdx < 0) throw new Error('missing signature');
  const message = q.slice(0, sigIdx);
  const params = new URLSearchParams(q);
  const signature = params.get('signature');
  const keyId = params.get('key_id');
  if (!signature || !keyId) throw new Error('missing signature or key_id');
  const key = (await getKeys()).get(keyId);
  if (!key) throw new Error('unknown key_id');
  const v = createVerify('SHA256');
  v.update(message);
  if (!v.verify(key, Buffer.from(signature, 'base64url'))) throw new Error('invalid signature');

  const p = new URLSearchParams(message);
  const userId = p.get('user_id');
  const transactionId = p.get('transaction_id');
  const ts = Number(p.get('timestamp'));
  if (!userId || !transactionId || !Number.isFinite(ts)) throw new Error('missing required fields');
  return {
    adNetwork: p.get('ad_network') ?? '', adUnit: p.get('ad_unit') ?? '', rewardAmount: Number(p.get('reward_amount') ?? 0),
    rewardItem: p.get('reward_item') ?? '', timestamp: ts, transactionId, userId, customData: p.get('custom_data') ?? undefined,
  };
}
