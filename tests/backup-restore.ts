import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migrateUp } from '../src/db/migrate.js';

const maintenanceUrl = new URL(process.env.TEST_PG_URL ?? 'postgres://127.0.0.1/postgres');
if (!process.env.TEST_PG_URL || maintenanceUrl.search || !['127.0.0.1', 'localhost', '[::1]'].includes(maintenanceUrl.hostname)) {
  throw new Error('Set TEST_PG_URL to a dedicated loopback PostgreSQL test cluster');
}
const maintenance = new pg.Client({ connectionString: maintenanceUrl.href });
const names = ['backup_source_', 'backup_restore_'].map((prefix) => prefix + randomBytes(8).toString('hex'));
const backupDir = mkdtempSync(join(tmpdir(), 'docfix-restore-'));
const created: string[] = [];
const clients: pg.Client[] = [];

function envFor(database: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PGHOST: maintenanceUrl.hostname.replace(/^\[|\]$/g, ''),
    PGPORT: maintenanceUrl.port || '5432',
    PGUSER: decodeURIComponent(maintenanceUrl.username),
    PGPASSWORD: decodeURIComponent(maintenanceUrl.password),
    PGDATABASE: database,
    PGSSLMODE: 'disable',
    BACKUP_DIR: backupDir,
  };
  delete env.PGSERVICE;
  delete env.PGHOSTADDR;
  return env;
}

function run(command: string, args: string[], database: string) {
  const result = spawnSync(command, args, { env: envFor(database), encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || command + ' failed');
  return result.stdout;
}

async function connect(database: string) {
  const url = new URL(maintenanceUrl);
  url.pathname = '/' + database;
  const client = new pg.Client({ connectionString: url.href });
  clients.push(client);
  await client.connect();
  return client;
}

async function snapshot(db: pg.Client) {
  const tables = (await db.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
  )).rows;
  const counts = [];
  for (const { tablename } of tables) {
    const { rows } = await db.query('SELECT count(*) AS count FROM public.' + db.escapeIdentifier(tablename));
    counts.push([tablename, rows[0].count]);
  }
  return {
    counts,
    migrations: (await db.query('SELECT * FROM schema_migrations ORDER BY name')).rows,
    purchases: (await db.query('SELECT * FROM purchase_transactions ORDER BY id')).rows,
    payouts: (await db.query('SELECT * FROM payouts ORDER BY id')).rows,
    audit: (await db.query('SELECT * FROM audit_logs ORDER BY id')).rows,
  };
}

try {
  await maintenance.connect();
  for (const name of names) {
    await maintenance.query('CREATE DATABASE ' + name);
    created.push(name);
  }
  const [sourceName, restoreName] = names;
  const source = await connect(sourceName);
  await migrateUp(source);
  const user = (await source.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
  await source.query(`INSERT INTO purchase_transactions
    (user_id,provider,transaction_id,product_id,kind,environment,currency,gross_minor,tax_minor,platform_fee_minor,net_minor,occurred_at)
    VALUES ($1,'revenuecat','restore-fixture','docfix_pro_monthly','initial','sandbox','INR',14900,1000,1900,12000,now())`, [user]);
  const promoter = (await source.query(`INSERT INTO promoters (kind,user_id,code,business_name,owner_name,category,city,state)
    VALUES ('partner',$1,'PBACKUP','Backup fixture','Fixture owner','other','Test city','Test state') RETURNING id`, [user])).rows[0].id;
  await source.query(`INSERT INTO payouts (promoter_id,amount_minor,created_by,status,paid_reference)
    VALUES ($1,12000,$2,'paid','restore-fixture')`, [promoter, user]);
  await source.query("INSERT INTO audit_logs(actor_id, action, entity, entity_id) VALUES ($1,'backup.fixture','user',$1::uuid::text)", [user]);
  const before = await snapshot(source);
  const backupScript = fileURLToPath(new URL('../scripts/backup-postgres.mjs', import.meta.url));
  const archive = run(process.execPath, [backupScript], sourceName).trim();
  const failed = spawnSync(process.execPath, [backupScript], { env: envFor(sourceName + '_missing'), encoding: 'utf8' });
  assert.equal(failed.status, 1);
  assert.deepEqual(readdirSync(backupDir), [basename(archive)]);

  run('pg_restore', ['--dbname', restoreName, '--no-password', '--exit-on-error', '--single-transaction', archive], restoreName);
  const restored = await connect(restoreName);
  assert.deepEqual(await snapshot(restored), before);
  const schema = (name: string) => run('pg_dump', ['--schema-only', '--no-password'], name)
    .split(/\r?\n/).filter((line) => !/^\\(?:un)?restrict\b/.test(line)).join('\n');
  assert.equal(schema(restoreName), schema(sourceName));
  await assert.rejects(restored.query("UPDATE audit_logs SET action = 'changed'"), /immutable|append.only/i);
  console.log('Restore verified: schema, ' + before.counts.length + ' table counts, migrations, purchases, payouts and immutable audit history');
} finally {
  for (const client of clients) await client.end();
  try {
    for (const name of created.reverse()) await maintenance.query('DROP DATABASE ' + name);
  } finally {
    await maintenance.end();
    for (const filename of readdirSync(backupDir)) unlinkSync(join(backupDir, filename));
    rmdirSync(backupDir);
  }
}
