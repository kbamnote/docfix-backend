import { many, one, withTx, type Db, type Queryable } from '../db/pool.js';
import { checkClaims } from '../domain/claimCheck.js';
import { AppError, audit, setting } from './core.js';
import { FACTS } from './content.js';

export type ApprovedContent = {
  title: string; body: string; hashtags: string[]; platform: string; format: string; language: string;
  status: string; version: number; provider_id: string | null; claim_issues: unknown[]; tool_slugs: string[];
};

export async function requireApprovedContent(db: Queryable, id: string, lock = false) {
  const item = await one<ApprovedContent>(db, `SELECT title, body, hashtags, platform, format, language,
    status, version, provider_id, claim_issues, tool_slugs FROM content_items WHERE id = $1` + (lock ? ' FOR SHARE' : ''), [id]);
  if (!item) throw new AppError(404, 'not_found', 'Content item not found');
  if (item.status !== 'approved') throw new AppError(409, 'content_not_approved', 'Approve this draft before preparing or recording a post');
  if (!isContentPublishable(item)) {
    throw new AppError(409, 'claim_issues', 'Review this content against current product facts before posting');
  }
  return item;
}

export function isContentPublishable(item: ApprovedContent) {
  if (item.status !== 'approved' || item.claim_issues.length) return false;
  const available = item.tool_slugs.every((slug) => FACTS.live.some((tool) => tool.slug === slug));
  const issues = checkClaims([item.title, item.body, ...item.hashtags].join('\n'), FACTS, {
    appLive: Boolean(process.env.ANDROID_PACKAGE || process.env.IOS_APP_ID),
  });
  return available && !issues.length;
}

export const VIDEO_SCRIPT_FORMATS = new Set(['reel_script', 'shorts_script', 'facebook_video_script', 'youtube_long_script', 'influencer_script']);

export async function readyToPost(db: Db, id: string) {
  const item = await requireApprovedContent(db, id);
  return {
    id, version: item.version, platform: item.platform, language: item.language, title: item.title,
    text: item.body,
    hashtags: item.hashtags,
    media_checklist: [
      'Check that the media matches this approved version.',
      'Use sample files and remove personal details from the recording or preview.',
      VIDEO_SCRIPT_FORMATS.has(item.format)
        ? 'Review captions, audio and framing in the destination platform preview.'
        : 'If adding an image, check its crop and legibility in the destination platform preview.',
      'Check the destination link and the UTM campaign tag before posting.',
    ],
  };
}

export async function manualPublicationHistory(db: Db, id: string) {
  return many(db, `SELECT id, content_version, platform, post_url, utm_campaign, recorded_at
    FROM content_publications WHERE content_id = $1 ORDER BY recorded_at DESC, id DESC`, [id]);
}

export async function recordManualPublication(db: Db, actorId: string, id: string, input: {
  version: number; post_url: string; utm_campaign: string;
}) {
  const url = new URL(input.post_url);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new AppError(400, 'invalid_post_url', 'Enter an HTTPS post URL without credentials');
  }
  return withTx(db, async (tx) => {
    const item = await requireApprovedContent(tx, id, true);
    if (item.version !== input.version) {
      throw new AppError(409, 'stale_content_version', 'Open the approved version again before recording a post');
    }
    const mode = await setting<string>(tx, 'automation_mode');
    if (!['manual', 'ai_assisted', 'semi_automatic', 'advanced'].includes(mode)) {
      throw new AppError(409, 'publishing_disabled', 'Manual publishing is unavailable in the current automation mode');
    }
    const row = await one<{ id: string }>(tx, `INSERT INTO content_publications
      (content_id, content_version, platform, post_url, utm_campaign, recorded_by)
      VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (post_url) DO NOTHING RETURNING id`,
    [id, item.version, item.platform, url.href, input.utm_campaign, actorId]);
    if (!row) throw new AppError(409, 'post_already_recorded', 'That external post URL is already recorded');
    await audit(tx, actorId, 'content.publication_recorded', 'content', id, {
      publication_id: row.id, version: item.version, platform: item.platform, utm_campaign: input.utm_campaign,
    });
    return row;
  });
}
