import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');

function listMigrations() {
  return fs.readdirSync(DIR).filter((f) => f.endsWith('.up.sql')).map((f) => f.replace('.up.sql', '')).sort();
}

/** Each migration runs in its own transaction and is recorded in schema_migrations. */
export async function migrateUp(client: pg.ClientBase) {
  await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  const applied: string[] = [];
  for (const name of listMigrations()) {
    if (done.has(name)) continue;
    const sql = fs.readFileSync(path.join(DIR, `${name}.up.sql`), 'utf8');
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [name]);
      await client.query('COMMIT');
      applied.push(name);
    } catch (e) {
      await client.query('ROLLBACK');
      throw new Error(`Migration ${name} failed: ${(e as Error).message}`);
    }
  }
  return applied;
}

/** Rolls back the most recent migration only. */
export async function migrateDown(client: pg.ClientBase) {
  const last = (await client.query('SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1')).rows[0]?.name;
  if (!last) return null;
  const sql = fs.readFileSync(path.join(DIR, `${last}.down.sql`), 'utf8');
  await client.query('BEGIN');
  try {
    await client.query(sql);
    await client.query('DELETE FROM schema_migrations WHERE name = $1', [last]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }
  return last;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const dir = process.argv[2] === 'down' ? 'down' : 'up';
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const r = dir === 'up' ? await migrateUp(client) : await migrateDown(client);
    console.log(dir === 'up' ? `Applied: ${(r as string[]).join(', ') || 'nothing (up to date)'}` : `Rolled back: ${r ?? 'nothing'}`);
  } finally {
    await client.end();
  }
}
