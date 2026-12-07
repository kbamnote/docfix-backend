import { afterAll, beforeAll, expect, it } from 'vitest';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { migrateDown, migrateUp } from '../src/db/migrate.js';
import { checkClaims } from '../src/domain/claimCheck.js';
import { libraryDrafts, seedContentLibrary } from '../src/services/content-library.js';
import { FACTS } from '../src/services/content.js';
import { freshDb, makeApp, makeUser } from './helpers.js';

let fixture: Awaited<ReturnType<typeof freshDb>>;
let app: FastifyInstance;

beforeAll(async () => {
  fixture = await freshDb();
  app = await makeApp(fixture.db);
});
afterAll(async () => {
  await app?.close();
  await fixture?.drop();
});

it('covers the current live tool library with 30 distinct claim-checked ideas per language', () => {
  const drafts = libraryDrafts();
  expect(drafts).toHaveLength(90);
  for (const language of ['en', 'hi', 'mr']) {
    const localized = drafts.filter((draft) => draft.language === language);
    expect(new Set(localized.map((draft) => draft.title)).size).toBe(30);
    expect(new Set(localized.flatMap((draft) => draft.tools))).toEqual(new Set(FACTS.live.map((tool) => tool.slug)));
    for (const draft of localized) {
      expect(checkClaims(draft.title + '\\n' + draft.body, FACTS, { appLive: false })).toEqual([]);
    }
  }
});

it('seeds only authorized drafts and preserves edits on a rerun or migration rollback', async () => {
  const { db } = fixture;
  const editor = await makeUser(db, ['content_creator']);
  const customer = await makeUser(db);
  await expect(seedContentLibrary(db, customer.id)).rejects.toMatchObject({ code: 'forbidden' });
  expect(await seedContentLibrary(db, editor.id)).toEqual({ inserted: 90, skipped: 0 });

  const page = async (number: number) => {
    const response = await app.inject({ url: '/v1/admin/content?status=draft&page=' + number, headers: editor.h });
    expect(response.statusCode).toBe(200);
    return response.json() as Array<{ id: string; source: string; seeded: boolean; claim_issues: unknown[]; status: string }>;
  };
  const first = await page(1);
  const second = await page(2);
  expect(first).toHaveLength(50);
  expect(second).toHaveLength(40);
  expect(new Set([...first, ...second].map((row) => row.id)).size).toBe(90);
  expect([...first, ...second].every((row) => row.seeded && row.source === 'human' && row.status === 'draft' && !row.claim_issues.length)).toBe(true);

  const id = second[0].id;
  const changed = await app.inject({ method: 'PUT', url: '/v1/admin/content/' + id, headers: editor.h,
    payload: { title: 'Edited starter draft', body: 'Use a sample file for the demonstration.', hashtags: ['docfix'] } });
  expect(changed.statusCode).toBe(200);
  expect(await seedContentLibrary(db, editor.id)).toEqual({ inserted: 0, skipped: 90 });

  const connection = new pg.Client({ connectionString: fixture.url });
  await connection.connect();
  try {
    expect(await migrateDown(connection)).toBe('018_search_performance');
    expect(await migrateDown(connection)).toBe('017_youtube_publications');
    expect(await migrateDown(connection)).toBe('016_meta_publications');
    expect(await migrateDown(connection)).toBe('015_telegram_publications');
    expect(await migrateDown(connection)).toBe('014_promoter_programs');
    expect(await migrateDown(connection)).toBe('013_business_reports');
    expect(await migrateDown(connection)).toBe('012_marketing_budget');
    expect(await migrateDown(connection)).toBe('011_growth_reporting');
    expect(await migrateDown(connection)).toBe('010_exam_requirements');
    expect(await migrateDown(connection)).toBe('009_retention_notifications');
    expect(await migrateDown(connection)).toBe('008_manual_publications');
    expect(await migrateDown(connection)).toBe('007_content_calendar');
    expect(await migrateDown(connection)).toBe('006_content_library');
    expect(await migrateUp(connection)).toEqual(['006_content_library', '007_content_calendar', '008_manual_publications', '009_retention_notifications', '010_exam_requirements', '011_growth_reporting', '012_marketing_budget', '013_business_reports', '014_promoter_programs', '015_telegram_publications', '016_meta_publications', '017_youtube_publications', '018_search_performance']);
  } finally {
    await connection.end();
  }
  expect(await seedContentLibrary(db, editor.id)).toEqual({ inserted: 0, skipped: 90 });
  expect((await db.query('SELECT title, version, seed_key FROM content_items WHERE id = $1', [id])).rows[0])
    .toMatchObject({ title: 'Edited starter draft', version: 2, seed_key: expect.stringMatching(/^starter-v1:/) });
  expect((await db.query("SELECT count(*) AS n FROM audit_logs WHERE action = 'content.create'")).rows[0].n).toBe(90);
});
