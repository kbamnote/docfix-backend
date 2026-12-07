import { many, one, withTx, type Db, type Queryable } from '../db/pool.js';
import { seal, unseal } from '../domain/totp.js';
import { AppError, audit } from './core.js';
import { requireApprovedContent } from './manual-publication.js';
import { deliverMeta, type MetaOutcome, type MetaPlatform } from './meta-graph.js';

type Destination = { account_id: string; access_token_enc: string };
type Delivery = {
  id: string; content_version: number; platform: MetaPlatform; account_id: string; image_url: string | null;
  status: string; attempts: number; retry_at: Date | null; container_id: string | null; remote_id: string | null;
  post_url: string | null; outcome: string | null; updated_at: Date;
};
type Publish = { version: number; platform: MetaPlatform; account_id: string; image_url: string | null };
const fields = 'id,content_version,platform,account_id,image_url,status,attempts,retry_at,container_id,remote_id,post_url,outcome,updated_at';

async function modeAllows(db: Queryable, lock = false) {
  const mode = await one<{ value: unknown }>(db, "SELECT value FROM app_settings WHERE key='automation_mode'" + (lock ? ' FOR SHARE' : ''));
  return mode?.value === 'semi_automatic' || mode?.value === 'advanced';
}

function assetOrigin() {
  try {
    const url = new URL(process.env.META_ASSET_ORIGIN ?? '');
    return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash ? url.origin : null;
  } catch { return null; }
}

function checkedImage(platform: MetaPlatform, image: string | null) {
  if (platform === 'facebook' && image === null) return null;
  if (platform === 'instagram' && image !== null) {
    try {
      const url = new URL(image);
      if (url.origin === assetOrigin() && !url.username && !url.password && !url.search && !url.hash &&
          /\.jpe?g$/i.test(url.pathname)) return url.href;
    } catch { /* Invalid link. */ }
  }
  throw new AppError(400, 'meta_image_required', 'Instagram requires a public JPEG URL from the configured marketing asset origin. Facebook uses text only.');
}

export async function metaDestinations(db: Db) {
  return many<{ platform: MetaPlatform; account_id: string }>(db, 'SELECT platform,account_id FROM meta_destinations ORDER BY platform');
}

export async function setMetaDestination(db: Db, actor: string, platform: MetaPlatform, account: string, accessToken: string) {
  let encrypted: string;
  try { encrypted = seal(accessToken); } catch { throw new AppError(503, 'meta_encryption_unavailable', 'Configure server-side encryption before storing Meta credentials.'); }
  await withTx(db, async (tx) => {
    await tx.query(`
      INSERT INTO meta_destinations(platform,account_id,access_token_enc) VALUES($1,$2,$3)
      ON CONFLICT(platform) DO UPDATE SET account_id=excluded.account_id,access_token_enc=excluded.access_token_enc,updated_at=now()`,
    [platform, account, encrypted]);
    await audit(tx, actor, 'meta.destination_saved', 'meta_destination', platform, { account_id: account });
  });
  return { platform, account_id: account };
}

export async function removeMetaDestination(db: Db, actor: string, platform: MetaPlatform) {
  return withTx(db, async (tx) => {
    const result = await tx.query('DELETE FROM meta_destinations WHERE platform=$1', [platform]);
    if (result.rowCount) await audit(tx, actor, 'meta.destination_removed', 'meta_destination', platform);
    return { disconnected: true };
  });
}

export async function metaPublicationInfo(db: Db, id: string) {
  return {
    destinations: await metaDestinations(db),
    asset_origin: assetOrigin(),
    mode_allows: await modeAllows(db),
    history: await many<Delivery>(db, `SELECT ${fields} FROM meta_publications WHERE content_id=$1 ORDER BY updated_at DESC,id DESC LIMIT 50`, [id]),
  };
}

async function validated(db: Queryable, id: string, input: Publish) {
  if (!await modeAllows(db, true)) throw new AppError(409, 'meta_mode_disabled', 'Use Semi-automatic or Advanced mode to publish.');
  const item = await requireApprovedContent(db, id, true);
  if (item.version !== input.version || item.platform !== input.platform || item.provider_id === 'mock') {
    throw new AppError(409, 'meta_content_changed', 'Choose the exact approved platform version with real content.');
  }
  const destination = await one<Destination>(db,
    'SELECT account_id,access_token_enc FROM meta_destinations WHERE platform=$1 FOR SHARE', [input.platform]);
  if (!destination || destination.account_id !== input.account_id) {
    throw new AppError(409, 'meta_destination_changed', 'Reload and confirm the configured Meta destination.');
  }
  const tags = item.hashtags.map((tag) => '#' + tag);
  const text = [item.title.trim(), item.body.trim(), tags.join(' ')].filter(Boolean).join('\n\n');
  if (!text || (input.platform === 'instagram' && (text.length > 2200 || tags.length > 30))) {
    throw new AppError(400, 'meta_caption_length', 'Instagram captions must fit in 2200 characters and 30 hashtags.');
  }
  return { text, destination, image: checkedImage(input.platform, input.image_url) };
}

export async function publishMeta(db: Db, actor: string, id: string, input: Publish, send = fetch) {
  const claim = await withTx(db, async (tx) => {
    const { image } = await validated(tx, id, input);
    const keys = [id, input.version, input.platform, input.account_id];
    const row = await one<Delivery>(tx, `
      INSERT INTO meta_publications(content_id,content_version,platform,account_id,image_url,status,attempts)
      VALUES($1,$2,$3,$4,$5,'sending',1)
      ON CONFLICT(content_id,content_version,platform,account_id) DO UPDATE SET
        status='sending', attempts=meta_publications.attempts+1, retry_at=NULL,updated_at=now()
      WHERE meta_publications.status IN ('waiting','retryable') AND meta_publications.retry_at<=now()
        AND meta_publications.attempts<12 AND meta_publications.image_url IS NOT DISTINCT FROM excluded.image_url
      RETURNING ${fields}`, [...keys, image]);
    const previous = row ?? await one<Delivery>(tx,
      `SELECT ${fields} FROM meta_publications WHERE content_id=$1 AND content_version=$2 AND platform=$3 AND account_id=$4`, keys);
    if (!previous || previous.image_url !== image) throw new AppError(409, 'meta_media_changed', 'Use the original image URL or approve a new content version.');
    if (row) await audit(tx, actor, 'meta.attempt_started', 'content', id, { delivery_id: row.id, platform: input.platform, attempt: row.attempts });
    return { row: previous, acquired: !!row };
  });
  if (!claim.acquired) return claim.row;

  const tx = await db.connect();
  try {
    await tx.query('BEGIN');
    let outcome: MetaOutcome;
    try {
      const { text, destination, image } = await validated(tx, id, input);
      let token: string;
      try { token = unseal(destination.access_token_enc); } catch {
        throw new AppError(503, 'meta_encryption_unavailable', 'The Meta credential could not be read.');
      }
      outcome = await deliverMeta({ platform: input.platform, account: destination.account_id, token, text, image,
        container: claim.row.container_id, attempts: claim.row.attempts }, send);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      outcome = { status: 'blocked', code: error.code, container: claim.row.container_id ?? undefined };
    }
    const row = await one<Delivery>(tx, `UPDATE meta_publications SET
      status=$2, outcome=$3, container_id=$4, remote_id=$5, post_url=$6,
      retry_at=CASE WHEN $7::int IS NULL THEN NULL ELSE now()+$7::int*interval '1 second' END, updated_at=now()
      WHERE id=$1 RETURNING ${fields}`, [
      claim.row.id, outcome.status, outcome.code, outcome.container ?? null, outcome.remoteId ?? null,
      outcome.permalink ?? null, outcome.retrySeconds ?? null,
    ]);
    await audit(tx, actor, 'meta.' + outcome.status, 'content', id, { delivery_id: claim.row.id, platform: input.platform, outcome: outcome.code });
    await tx.query('COMMIT');
    return row!;
  } catch {
    await tx.query('ROLLBACK').catch(() => {});
    throw new AppError(503, 'meta_delivery_unconfirmed', 'Check the Meta account for this post before taking further action.');
  } finally { tx.release(); }
}
