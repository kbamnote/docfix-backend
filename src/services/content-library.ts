import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { many, one, withTx, type Db } from '../db/pool.js';
import { checkClaims } from '../domain/claimCheck.js';
import { can, type Role } from '../domain/rbac.js';
import { audit, AppError } from './core.js';
import { FACTS } from './content.js';

const languages = ['en', 'hi', 'mr'] as const;
type Language = (typeof languages)[number];
type Topic = { key: string; tools: string[] } & Record<Language, [title: string, body: string]>;
const require = createRequire(import.meta.url);
const topics = require('../domain/content-library.json') as Topic[];

export function libraryDrafts() {
  const live = new Set(FACTS.live.map((tool) => tool.slug));
  const keys = new Set<string>();
  return topics.flatMap((topic) => {
    if (keys.has(topic.key) || !topic.tools.length || topic.tools.some((slug) => !live.has(slug))) {
      throw new Error('Invalid starter topic: ' + topic.key);
    }
    keys.add(topic.key);
    return languages.map((language) => {
      const [title, body] = topic[language];
      const issues = checkClaims(title + '\n' + body, FACTS, { appLive: false });
      if (!title.trim() || !body.trim() || issues.length) {
        throw new Error('Invalid starter draft: ' + topic.key + '/' + language + ' ' + issues.map((issue) => issue.match).join(', '));
      }
      return { seedKey: 'starter-v1:' + topic.key + ':' + language, language, title, body, tools: topic.tools };
    });
  });
}

// Stable IDs also identify seeded records when the seed-key column is rolled back and reapplied.
function draftId(seedKey: string) {
  const hex = createHash('sha256').update('docfix:content:' + seedKey).digest('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), '8' + hex.slice(13, 16), 'a' + hex.slice(17, 20), hex.slice(20, 32)].join('-');
}

export async function seedContentLibrary(db: Db, actorId: string) {
  const drafts = libraryDrafts();
  return withTx(db, async (tx) => {
    const actor = await many<{ role: Role }>(tx, `SELECT r.role FROM user_roles r JOIN users u ON u.id = r.user_id
      WHERE u.id = $1 AND u.status = 'active'`, [actorId]);
    if (!can(actor.map((row) => row.role), 'content.manage')) {
      throw new AppError(403, 'forbidden', 'Seed actor must be active and have content.manage');
    }
    let inserted = 0;
    for (const draft of drafts) {
      const id = draftId(draft.seedKey);
      const row = await one<{ id: string }>(tx, `INSERT INTO content_items
        (id, seed_key, format, platform, language, tool_slugs, title, body, source, status, created_by)
        VALUES ($1,$2,'tutorial','website',$3,$4,$5,$6,'human','draft',$7)
        ON CONFLICT DO NOTHING RETURNING id`,
      [id, draft.seedKey, draft.language, draft.tools, draft.title, draft.body, actorId]);
      if (row) {
        await audit(tx, actorId, 'content.create', 'content', row.id, { seed_key: draft.seedKey });
        inserted++;
      } else {
        await tx.query('UPDATE content_items SET seed_key = $2 WHERE id = $1 AND seed_key IS NULL', [id, draft.seedKey]);
      }
    }
    return { inserted, skipped: drafts.length - inserted };
  });
}
