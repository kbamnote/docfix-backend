import { many, one, withTx, type Db } from '../db/pool.js';
import { AppError, audit } from './core.js';
import { FACTS } from './content.js';

export const PLAN_LENGTHS = [7, 30, 90, 365] as const;
const slots = ['Tutorial', 'Demo', 'Educational'] as const;

export function calendarPlan(start: string, days: number) {
  const groups = new Map<string, typeof FACTS.live>();
  for (const tool of FACTS.live) {
    const group = groups.get(tool.category) ?? [];
    group.push(tool);
    groups.set(tool.category, group);
  }
  const tools: typeof FACTS.live = [];
  const largestGroup = Math.max(0, ...Array.from(groups.values(), (group) => group.length));
  for (let index = 0; index < largestGroup; index++) {
    for (const group of groups.values()) {
      if (group[index]) tools.push(group[index]);
    }
  }
  const startMs = Date.parse(start + 'T00:00:00Z');
  if (!tools.length) throw new AppError(409, 'no_live_tools', 'The live tool registry is empty');
  return Array.from({ length: days }, (_, offset) => {
    const day = new Date(startMs + offset * 86_400_000).toISOString().slice(0, 10);
    return slots.map((kind, index) => {
      const tool = tools[(offset * slots.length + index) % tools.length];
      return { day, slot: index + 1, topic: kind + ' — ' + tool.name, tool_slug: tool.slug };
    });
  }).flat();
}

export async function generateCalendar(db: Db, actorId: string, start: string, days: number, platform: string) {
  const plan = calendarPlan(start, days);
  return withTx(db, async (tx) => {
    const { rowCount } = await tx.query(`INSERT INTO content_calendar (day, slot, topic, tool_slug, platform, created_by)
      SELECT day, slot, topic, tool_slug, $2, $3
      FROM jsonb_to_recordset($1::jsonb) AS plan(day date, slot smallint, topic text, tool_slug text)
      ORDER BY day, slot ON CONFLICT ON CONSTRAINT content_calendar_day_slot DO NOTHING`,
    [JSON.stringify(plan), platform, actorId]);
    const inserted = rowCount ?? 0;
    if (inserted) await audit(tx, actorId, 'calendar.generate', 'content_calendar', null, { start, days, platform, inserted });
    return { inserted, skipped: plan.length - inserted };
  });
}

export async function listCalendar(db: Db, start: string, days: number) {
  return {
    items: await many(db, `SELECT c.id, to_char(c.day, 'YYYY-MM-DD') AS day, c.slot, c.topic, c.tool_slug, c.content_id, c.platform, c.status, c.version,
        i.title AS content_title, i.status AS content_status
      FROM content_calendar c LEFT JOIN content_items i ON i.id = c.content_id
      WHERE c.day >= $1::date AND c.day < $1::date + $2::integer ORDER BY c.day, c.slot`, [start, days]),
    tools: FACTS.live.map(({ slug, name }) => ({ slug, name })),
  };
}

export async function findCalendarContent(db: Db, query: string) {
  return many(db, `SELECT id, title, status FROM content_items
    WHERE status <> 'archived' AND strpos(lower(title), lower($1)) > 0
    ORDER BY updated_at DESC, id DESC LIMIT 25`, [query]);
}

type CalendarEdit = {
  day: string; slot: number; topic: string; tool_slug: string; content_id: string | null;
  platform: string; status: 'planned' | 'skipped'; version: number;
};

export async function editCalendarSlot(db: Db, actorId: string, id: string, edit: CalendarEdit) {
  if (!FACTS.live.some((tool) => tool.slug === edit.tool_slug)) throw new AppError(400, 'unknown_tool', 'Choose a live tool');
  try {
    return await withTx(db, async (tx) => {
      if (edit.content_id) {
        const item = await one<{ status: string }>(tx, 'SELECT status FROM content_items WHERE id = $1 FOR SHARE', [edit.content_id]);
        if (!item || item.status === 'archived') throw new AppError(400, 'unavailable_content', 'Choose an available draft or approved item');
      }
      const row = await one<{ version: number }>(tx, `UPDATE content_calendar
        SET day=$2, slot=$3, topic=$4, tool_slug=$5, content_id=$6, platform=$7, status=$8, version=version+1, updated_at=now()
        WHERE id=$1 AND version=$9 RETURNING version`,
      [id, edit.day, edit.slot, edit.topic, edit.tool_slug, edit.content_id, edit.platform, edit.status, edit.version]);
      if (!row) {
        if (!await one(tx, 'SELECT 1 FROM content_calendar WHERE id = $1', [id])) throw new AppError(404, 'not_found', 'Calendar slot not found');
        throw new AppError(409, 'stale_slot', 'This slot was changed. Reload before editing again.');
      }
      await audit(tx, actorId, 'calendar.edit', 'content_calendar', id, {
        day: edit.day, slot: edit.slot, platform: edit.platform, status: edit.status, content_id: edit.content_id, version: row.version,
      });
      return row;
    });
  } catch (error) {
    if ((error as { constraint?: string }).constraint === 'content_calendar_day_slot') {
      throw new AppError(409, 'slot_occupied', 'That date and slot are already occupied');
    }
    throw error;
  }
}
