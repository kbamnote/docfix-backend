import { many, one, withTx, type Db, type Queryable } from '../db/pool.js';
import { seal, unseal } from '../domain/totp.js';
import { AppError, audit } from './core.js';
import { requireApprovedContent } from './manual-publication.js';
import { readYoutubeAsset, uploadYoutube, youtubeConfig, type YoutubeVisibility } from './youtube-provider.js';

type Destination = { channel_id: string; refresh_token_enc: string };
type Input = { version: number; channel_id: string; asset_name: string; asset_sha256: string; visibility: YoutubeVisibility; made_for_kids: boolean };
type Delivery = {
  id: string; content_version: number; channel_id: string; asset_name: string; asset_sha256: string;
  requested_visibility: YoutubeVisibility; made_for_kids: boolean; state: string; attempts: number; retry_at: Date | null;
  video_id: string | null; actual_visibility: YoutubeVisibility | null; outcome: string | null; updated_at: Date;
};
const fields = 'id,content_version,channel_id,asset_name,asset_sha256,requested_visibility,made_for_kids,state,attempts,retry_at,video_id,actual_visibility,outcome,updated_at';

export async function youtubeDestination(db: Db) {
  return { destination: await one<{ channel_id: string }>(db, 'SELECT channel_id FROM youtube_destination'), server_configured: !!youtubeConfig() };
}

export async function saveYoutubeDestination(db: Db, actor: string, channel: string, refreshToken: string) {
  let encrypted: string;
  try { encrypted = seal(refreshToken); } catch { throw new AppError(503, 'youtube_encryption_unavailable', 'Configure server encryption before saving credentials.'); }
  await withTx(db, async (tx) => {
    await tx.query(`INSERT INTO youtube_destination(channel_id,refresh_token_enc) VALUES($1,$2)
      ON CONFLICT(singleton) DO UPDATE SET channel_id=excluded.channel_id,refresh_token_enc=excluded.refresh_token_enc`, [channel, encrypted]);
    await audit(tx, actor, 'youtube.destination_saved', 'youtube_destination', channel);
  });
  return { channel_id: channel };
}

export async function disconnectYoutubeDestination(db: Db, actor: string) {
  await withTx(db, async (tx) => {
    const row = await one<{ channel_id: string }>(tx, 'DELETE FROM youtube_destination RETURNING channel_id');
    if (row) await audit(tx, actor, 'youtube.destination_removed', 'youtube_destination', row.channel_id);
  });
  return { disconnected: true };
}

async function modeAllows(db: Queryable, lock = false) {
  const mode = await one<{ value: unknown }>(db, "SELECT value FROM app_settings WHERE key='automation_mode'" + (lock ? ' FOR SHARE' : ''));
  return mode?.value === 'semi_automatic' || mode?.value === 'advanced';
}

function visible(row: Delivery) {
  return { ...row, watch_url: row.video_id ? 'https://www.youtube.com/watch?v=' + row.video_id : null };
}

export async function youtubeInfo(db: Db, id: string) {
  const info = await youtubeDestination(db);
  const history = await many<Delivery>(db, `SELECT ${fields} FROM youtube_publications WHERE content_id=$1 ORDER BY updated_at DESC,id DESC LIMIT 50`, [id]);
  return { ...info, mode_allows: await modeAllows(db), history: history.map(visible) };
}

function requireConfig() {
  const config = youtubeConfig();
  if (!config) throw new AppError(503, 'youtube_unavailable', 'Configure the OAuth client and staged-video directory on the API server.');
  return config;
}

export async function inspectYoutubeAsset(name: string) {
  const { size, sha256 } = await readYoutubeAsset(requireConfig().directory, name);
  return { asset_name: name, size, sha256 };
}

async function validated(db: Queryable, id: string, input: Input) {
  if (!await modeAllows(db, true)) throw new AppError(409, 'youtube_mode_disabled', 'Use Semi-automatic or Advanced mode to upload.');
  const item = await requireApprovedContent(db, id, true);
  if (item.version !== input.version || item.platform !== 'youtube' || item.provider_id === 'mock') {
    throw new AppError(409, 'youtube_content_changed', 'Select a current approved YouTube version with real content.');
  }
  const destination = await one<Destination>(db, 'SELECT channel_id,refresh_token_enc FROM youtube_destination FOR SHARE');
  if (!destination || destination.channel_id !== input.channel_id) {
    throw new AppError(409, 'youtube_destination_changed', 'Reload and confirm the configured channel.');
  }
  const title = item.title.trim();
  const description = [item.body.trim(), item.hashtags.map((tag) => '#' + tag).join(' ')].filter(Boolean).join('\n\n');
  if (!title || title.length > 100 || Buffer.byteLength(description) > 5000 || /[<>]/.test(title + description)) {
    throw new AppError(400, 'youtube_metadata_invalid', 'The approved title and description must fit YouTube’s limits and omit angle brackets.');
  }
  return { title, description, destination };
}

export async function publishYoutube(db: Db, actor: string, id: string, input: Input, send = fetch) {
  const config = requireConfig();
  const claim = await withTx(db, async (tx) => {
    await validated(tx, id, input);
    const keys = [id, input.version, input.channel_id];
    const taken = await one<Delivery>(tx, `
      INSERT INTO youtube_publications(content_id,content_version,channel_id,asset_name,asset_sha256,requested_visibility,made_for_kids,state,attempts)
      VALUES($1,$2,$3,$4,$5,$6,$7,'sending',1)
      ON CONFLICT(content_id,content_version,channel_id) DO UPDATE SET
        state='sending',attempts=youtube_publications.attempts+1,retry_at=NULL,updated_at=now()
      WHERE youtube_publications.state='retryable' AND youtube_publications.retry_at<=now()
        AND youtube_publications.attempts<3 AND youtube_publications.asset_name=excluded.asset_name
        AND youtube_publications.asset_sha256=excluded.asset_sha256
        AND youtube_publications.requested_visibility=excluded.requested_visibility
        AND youtube_publications.made_for_kids=excluded.made_for_kids
      RETURNING ${fields}`, [...keys, input.asset_name, input.asset_sha256, input.visibility, input.made_for_kids]);
    const existing = taken ?? await one<Delivery>(tx,
      `SELECT ${fields} FROM youtube_publications WHERE content_id=$1 AND content_version=$2 AND channel_id=$3`, keys);
    if (!existing || existing.asset_name !== input.asset_name || existing.asset_sha256 !== input.asset_sha256 ||
        existing.requested_visibility !== input.visibility || existing.made_for_kids !== input.made_for_kids) {
      throw new AppError(409, 'youtube_upload_changed', 'The original file, visibility and audience declaration are fixed for this content version.');
    }
    if (taken) await audit(tx, actor, 'youtube.attempt_started', 'content', id, { delivery_id: taken.id, attempt: taken.attempts, visibility: input.visibility });
    return { row: existing, acquired: !!taken };
  });
  if (!claim.acquired) return visible(claim.row);

  const tx = await db.connect();
  try {
    await tx.query('BEGIN');
    let result: Awaited<ReturnType<typeof uploadYoutube>> | { state: 'blocked'; outcome: string };
    try {
      const { title, description, destination } = await validated(tx, id, input);
      const { data, sha256 } = await readYoutubeAsset(config.directory, input.asset_name);
      if (sha256 !== input.asset_sha256) throw new AppError(409, 'youtube_asset_changed', 'The staged video changed after it was inspected.');
      let refreshToken: string;
      try { refreshToken = unseal(destination.refresh_token_enc); } catch {
        throw new AppError(503, 'youtube_encryption_unavailable', 'The saved YouTube credential could not be read.');
      }
      result = await uploadYoutube({
        ...config, refreshToken, channel: destination.channel_id, title, description,
        data, visibility: input.visibility, kids: input.made_for_kids,
      }, send);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      result = { state: 'blocked', outcome: error.code };
    }
    if (result.state === 'retryable' && claim.row.attempts >= 3) result = { state: 'failed', outcome: 'attempts_exhausted' };
    const delivery = await one<Delivery>(tx, `UPDATE youtube_publications SET state=$2,outcome=$3,video_id=$4,
      actual_visibility=$5,retry_at=CASE WHEN $2='retryable' THEN now()+interval '2 minutes' ELSE NULL END,updated_at=now()
      WHERE id=$1 RETURNING ${fields}`, [claim.row.id, result.state, result.outcome,
      result.state === 'uploaded' ? result.video : null, result.state === 'uploaded' ? result.actualVisibility ?? null : null]);
    await audit(tx, actor, 'youtube.' + result.state, 'content', id, { delivery_id: claim.row.id, outcome: result.outcome });
    await tx.query('COMMIT');
    return visible(delivery!);
  } catch {
    await tx.query('ROLLBACK').catch(() => {});
    throw new AppError(503, 'youtube_upload_unconfirmed', 'Check YouTube Studio and delivery history before uploading again.');
  } finally { tx.release(); }
}
