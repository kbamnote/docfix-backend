import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';

function run(command, args) {
  const env = { ...process.env, PGCONNECT_TIMEOUT: process.env.PGCONNECT_TIMEOUT || '10' };
  if (!env.PGSERVICE) delete env.PGSERVICE;
  if (!env.PGHOSTADDR) delete env.PGHOSTADDR;
  const result = spawnSync(command, args, {
    stdio: ['ignore', 'ignore', 'inherit'],
    env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(command + ' failed (' + (result.signal || result.status) + ')');
}

function backup() {
  const { BACKUP_DIR, PGDATABASE, PGSERVICE } = process.env;
  if (!BACKUP_DIR || !isAbsolute(BACKUP_DIR)) throw new Error('Set BACKUP_DIR to an absolute directory path');
  if (!PGDATABASE && !PGSERVICE) throw new Error('Set PGSERVICE or PGDATABASE for the source database');
  if (process.platform !== 'win32') process.umask(0o077);
  mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });

  const timestamp = new Date().toISOString().replaceAll(':', '-');
  const temp = mkdtempSync(join(BACKUP_DIR, '.docfix-' + timestamp + '-'));
  const archive = join(temp, 'backup.partial');
  const destination = join(BACKUP_DIR, basename(temp).slice(1) + '.dump');
  try {
    run('pg_dump', ['--format=custom', '--no-password', '--lock-wait-timeout=30s', '--file', archive]);
    run('pg_restore', ['--list', archive]);
    // Publish only a successfully closed, readable archive on the same filesystem.
    renameSync(archive, destination);
    console.log(destination);
  } finally {
    try {
      unlinkSync(archive);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    } finally {
      rmdirSync(temp);
    }
  }
}

try {
  backup();
} catch (error) {
  console.error('DocFix backup failed: ' + error.message);
  process.exitCode = 1;
}
