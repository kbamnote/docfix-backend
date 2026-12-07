import { afterAll, beforeAll, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { calendarPlan, PLAN_LENGTHS } from '../src/services/content-calendar.js';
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

it.each(PLAN_LENGTHS)('plans three distinct live-tool slots per day for %i days', (days) => {
  const plan = calendarPlan('2028-02-27', days);
  expect(plan).toHaveLength(days * 3);
  expect(new Set(plan.map(({ day, slot }) => day + ':' + slot)).size).toBe(days * 3);
  expect(plan.slice(6, 9).map(({ day, slot }) => [day, slot])).toEqual([['2028-02-29', 1], ['2028-02-29', 2], ['2028-02-29', 3]]);
  expect(plan.every((entry) => FACTS.live.some((tool) => tool.slug === entry.tool_slug))).toBe(true);
});

it('protects calendar access, persists plans without overwriting edits, and audits changes', async () => {
  const editor = await makeUser(fixture.db, ['content_creator']);
  const finance = await makeUser(fixture.db, ['finance_manager']);
  const path = '/v1/admin/content-calendar';
  const start = '2028-02-27';
  const draft = { start, days: 7, platform: 'website' };
  const generate = (headers = editor.h, payload = draft) => app.inject({ method: 'POST', url: path + '/generate', headers, payload });
  const read = (days = 7) => app.inject({ url: path + '?start=' + start + '&days=' + days, headers: editor.h });
  expect((await app.inject({ url: path + '?start=' + start, headers: finance.h })).statusCode).toBe(403);
  expect((await generate(finance.h)).statusCode).toBe(403);
  expect((await generate(editor.h, { ...draft, start: '2028-02-30' })).statusCode).toBe(400);
  expect((await generate(editor.h, { ...draft, days: 8 })).statusCode).toBe(400);
  const parallel = await Promise.all([generate(), generate()]);
  expect(parallel.map((result) => result.json().inserted).sort((a, b) => a - b)).toEqual([0, 21]);
  const entries = (await read()).json().items;
  expect(entries).toHaveLength(21);
  const { id, day, slot, tool_slug, version } = entries[0];
  const created = await app.inject({ method: 'POST', url: '/v1/admin/content', headers: editor.h, payload: {
    format: 'tutorial', platform: 'website', language: 'en', tool_slugs: [tool_slug], title: 'Calendar test attachment', body: 'Use a sample file.',
  } });
  expect(created.statusCode).toBe(200);
  const content = await app.inject({ url: path + '/content?q=calendar%20test', headers: editor.h });
  expect(content.json()).toEqual([{ id: created.json().id, title: 'Calendar test attachment', status: 'draft' }]);
  const payload = { day, slot, tool_slug, version, status: 'skipped', platform: 'email', topic: 'Staff changed this slot', content_id: created.json().id };
  const edit = (body: object, headers = editor.h) => app.inject({ method: 'PUT', url: path + '/' + id, headers, payload: body });
  expect((await edit(payload, finance.h)).statusCode).toBe(403);
  expect((await edit({ ...payload, slot: 2 })).json().error).toBe('slot_occupied');
  expect((await edit({ ...payload, tool_slug: 'unavailable' })).json().error).toBe('unknown_tool');
  expect((await edit(payload)).json()).toEqual({ version: 2 });
  expect((await edit(payload)).json().error).toBe('stale_slot');
  expect((await generate(editor.h, { ...draft, days: 365 })).json()).toEqual({ inserted: 1074, skipped: 21 });
  const all = (await read(365)).json().items;
  expect(all).toHaveLength(1095);
  expect(all[0]).toMatchObject({ topic: payload.topic, status: 'skipped', platform: 'email', content_title: 'Calendar test attachment', version: 2 });
  const audit = await fixture.db.query("SELECT action FROM audit_logs WHERE entity = 'content_calendar' ORDER BY id");
  expect(audit.rows.map(({ action }) => action)).toEqual(['calendar.generate', 'calendar.edit', 'calendar.generate']);
});
