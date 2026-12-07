import { many, one, withTx, type Db, type Queryable } from '../db/pool.js';
import { AppError, audit } from './core.js';
import { requireApprovedContent, type ApprovedContent } from './manual-publication.js';

type Status = 'sending' | 'published' | 'retryable' | 'failed' | 'uncertain' | 'blocked';
type Delivery = {
  id: string; content_version: number; channel: string; status: Status; attempts: number;
  retry_at: Date | null; message_id: number | null; outcome: string | null; updated_at: Date;
};
const fields = 'id,content_version,channel,status,attempts,retry_at,message_id,outcome,updated_at';
const allowedMode = (mode: unknown) => mode === 'semi_automatic' || mode === 'advanced';

function telegramConfig() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const channel = process.env.TELEGRAM_CHANNEL?.replace(/^@/, '').toLowerCase();
  return token && /^[0-9]{5,20}:[A-Za-z0-9_-]{20,100}$/.test(token) &&
    channel && /^[a-z][a-z0-9_]{4,31}$/.test(channel) ? { token, channel } : null;
}

function display(delivery: Delivery) {
  return { ...delivery, post_url: delivery.message_id === null ? null : `https://t.me/${delivery.channel}/${delivery.message_id}` };
}

async function publishingMode(db: Queryable, lock = false) {
  return (await one<{ value: unknown }>(db, "SELECT value FROM app_settings WHERE key='automation_mode'" + (lock ? ' FOR SHARE' : '')))?.value;
}

export async function telegramPublicationInfo(db: Db, id: string) {
  const config = telegramConfig();
  const history = await many<Delivery>(db, `
    SELECT ${fields} FROM telegram_publications WHERE content_id=$1 ORDER BY created_at DESC,id DESC LIMIT 50`, [id]);
  return { channel: config?.channel ?? null, mode_allows: allowedMode(await publishingMode(db)), history: history.map(display) };
}

async function approvedPayload(db: Queryable, id: string, version: number, lock = false) {
  if (!allowedMode(await publishingMode(db, lock))) {
    throw new AppError(409, 'telegram_mode_disabled', 'Telegram publishing requires Semi-automatic or Advanced automation mode.');
  }
  const item = await requireApprovedContent(db, id, lock);
  if (item.version !== version || item.platform !== 'telegram') {
    throw new AppError(409, 'telegram_content_changed', 'Select the current approved Telegram version.');
  }
  if (item.provider_id === 'mock') throw new AppError(409, 'mock_publication', 'Mock content cannot be sent through Telegram.');
  const text = messageText(item);
  if (!text || text.length > 4096) throw new AppError(400, 'telegram_message_length', 'The approved post must fit in 4096 characters.');
  return text;
}

function messageText(item: ApprovedContent) {
  return [item.title.trim(), item.body.trim(), item.hashtags.map((tag) => '#' + tag).join(' ')].filter(Boolean).join('\n\n');
}

type Outcome = { status: Exclude<Status, 'sending'>; code: string; messageId?: number; retrySeconds?: number };

async function sendTelegram(config: NonNullable<ReturnType<typeof telegramConfig>>, text: string, attempt: number, send: typeof fetch): Promise<Outcome> {
  try {
    const response = await send('https://api.telegram.org/bot' + config.token + '/sendMessage', {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: '@' + config.channel, text, link_preview_options: { is_disabled: true } }),
      signal: AbortSignal.timeout(8000),
    });
    const data = await response.json() as {
      ok?: boolean; error_code?: number; parameters?: { retry_after?: number };
      result?: { message_id?: number; chat?: { username?: string } };
    };
    const messageId = data?.result?.message_id;
    if (response.ok && data?.ok === true && Number.isSafeInteger(messageId) && messageId! > 0 &&
        data.result?.chat?.username?.toLowerCase() === config.channel) {
      return { status: 'published', code: 'accepted', messageId };
    }
    if (response.status === 429 && data?.ok === false && data.error_code === 429) {
      if (attempt >= 3) return { status: 'failed', code: 'rate_limit_attempts_exhausted' };
      const wait = data.parameters?.retry_after;
      if (typeof wait === 'number' && wait > 2_147_483_647) return { status: 'failed', code: 'rate_limit_too_long' };
      return { status: 'retryable', code: 'rate_limited', retrySeconds: Number.isSafeInteger(wait) && wait! > 0 ? wait : 60 };
    }
    if (response.status >= 400 && response.status < 500 && data?.ok === false) {
      return { status: 'failed', code: 'provider_rejected' };
    }
  } catch { /* Errors may contain a request URL with the provider credential. */ }
  return { status: 'uncertain', code: 'delivery_unconfirmed' };
}

export async function publishTelegram(db: Db, actor: string, id: string, version: number, send = fetch) {
  const config = telegramConfig();
  if (!config) throw new AppError(503, 'telegram_unavailable', 'Configure the Telegram bot token and public channel on the API server.');
  const claim = await withTx(db, async (tx) => {
    await approvedPayload(tx, id, version, true);
    const taken = await one<Delivery>(tx, `
      INSERT INTO telegram_publications(content_id,content_version,channel,status,attempts,actor_id)
      VALUES($1,$2,$3,'sending',1,$4)
      ON CONFLICT(content_id,content_version,channel) DO UPDATE SET
        status='sending',attempts=telegram_publications.attempts+1,retry_at=NULL,outcome=NULL,actor_id=$4,updated_at=now()
      WHERE telegram_publications.status='retryable' AND telegram_publications.retry_at<=now()
        AND telegram_publications.attempts<3
      RETURNING ${fields}`, [id, version, config.channel, actor]);
    if (taken) {
      await audit(tx, actor, 'telegram.attempt_started', 'content', id, { delivery_id: taken.id, version, channel: config.channel, attempt: taken.attempts });
      return taken;
    }
    const previous = await one<Delivery>(tx, `
      SELECT ${fields} FROM telegram_publications WHERE content_id=$1 AND content_version=$2 AND channel=$3`, [id, version, config.channel]);
    if (!previous) throw new AppError(409, 'telegram_attempt_conflict', 'Reload the Telegram publishing panel.');
    return { ...previous, existing: true };
  });
  if ('existing' in claim) return display(claim);

  const tx = await db.connect();
  try {
    await tx.query('BEGIN');
    let outcome: Outcome;
    try {
      const text = await approvedPayload(tx, id, version, true);
      outcome = await sendTelegram(config, text, claim.attempts, send);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      outcome = { status: 'blocked', code: error.code };
    }
    const delivery = await one<Delivery>(tx, `
      UPDATE telegram_publications SET status=$2,outcome=$3,message_id=$4,
        retry_at=CASE WHEN $5::int IS NULL THEN NULL ELSE now()+$5::int*interval '1 second' END, updated_at=now()
      WHERE id=$1 RETURNING ${fields}`, [claim.id, outcome.status, outcome.code, outcome.messageId ?? null, outcome.retrySeconds ?? null]);
    await audit(tx, actor, 'telegram.' + outcome.status, 'content', id, {
      delivery_id: claim.id, version, channel: config.channel, attempt: claim.attempts, outcome: outcome.code,
    });
    await tx.query('COMMIT');
    return display(delivery!);
  } catch {
    await tx.query('ROLLBACK').catch(() => {});
    // The durable claim prevents resending if Telegram received the message before the transaction failed.
    throw new AppError(503, 'telegram_delivery_unconfirmed', 'Delivery could not be confirmed. Check the channel and publication history before taking further action.');
  } finally {
    tx.release();
  }
}
