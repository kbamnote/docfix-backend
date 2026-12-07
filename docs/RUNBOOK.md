# DocFix AI incident response and PostgreSQL recovery

## Incident response

1. **Triage.** Check API health, database and Redis connectivity, web error rates, and provider or background-job failures. Record the time in UTC, symptoms, current release and affected users or features. Assign an incident lead and a single incident log.
2. **Contain.** Limit access to the affected component. Use the AI emergency stop for unexpected AI spend and verify that further generation is blocked. Revoke affected sessions and rotate compromised credentials through the secret manager. Preserve the evidence needed to investigate.
3. **Preserve evidence and coordinate.** Save release identifiers, timestamps, audit records and redacted logs in restricted storage. Record the affected data categories and time window. The owner coordinates with security and privacy contacts about any user, regulator or provider notifications.
4. **Recover and close.** Verify remediation in isolation. For data recovery, follow the separate-target procedure below. Confirm affected flows and callbacks, monitor for recurrence, and record the impact, cause, recovery times and follow-up owners.

## Daily PostgreSQL backup

Install Node.js and `pg_dump` and `pg_restore` compatible with the source PostgreSQL version. Configure a backup identity with read access to the required schemas, tables and sequences. Prefer a named libpq service with a restricted password file. Set `BACKUP_DIR` to an absolute path on a private encrypted volume. On Windows, configure the directory ACL for the backup user. The command also supports standard `PGHOST`, `PGPORT`, `PGUSER`, and `PGDATABASE` settings, with credentials in `PGPASSFILE`.

```bash
PGSERVICE=docfix-backup BACKUP_DIR=/srv/docfix/backups npm run db:backup
```

On Linux, install a crontab for the backup user. This example runs at 02:15 in the scheduler’s local timezone. Configure failure notifications and use the paths for the chosen host.

```cron
PATH=/usr/local/bin:/usr/bin:/bin
PGSERVICE=docfix-backup
PGSERVICEFILE=/etc/docfix/pg-services.conf
PGPASSFILE=/etc/docfix/backup.pgpass
BACKUP_DIR=/srv/docfix/backups
15 2 * * * cd /srv/docfix/app && /usr/bin/timeout 2h npm run db:backup
```

The script publishes a timestamped custom archive after the dump succeeds and `pg_restore --list` reads its catalog. Success prints the path. Monitor for failures, missing daily archives and low storage. Copy completed archives to separately controlled encrypted storage and apply the approved retention policy there. The script keeps earlier archives. Back up cluster-level roles and configuration separately and keep a protected copy of the required application secrets, including the MFA encryption key.

## Restore into a fresh database

1. Record the release, archive timestamp, target and operator approval. Use an isolated, empty target on a compatible version. Provision roles or extensions required by the archive. Disable outbound provider integrations and jobs in the recovery environment.
2. Configure a distinct libpq service for the recovery database. Confirm the host and database before restoring. Use one transaction and stop on errors.

   ```bash
   psql --dbname='service=docfix-recovery' -X --no-password -v ON_ERROR_STOP=1 -c 'select current_database(), inet_server_addr();'
   pg_restore --dbname='service=docfix-recovery' --no-password --single-transaction --exit-on-error /path/to/verified.dump
   ```

3. Compare the migration list, table counts, purchase and payout totals in integer paise, and audit continuity with the checkpoint. Verify application health, authentication and entitlements. Reconcile events after the backup, including refunds, payouts, webhook replays and account deletions. Reapply required deletions before restored data is accessible to users.
4. Record observed restore time and archive age. Obtain explicit owner approval before a production cutover. Retain the prior source for rollback and verify critical flows again after traffic switches.

## Local restore drill

Use a dedicated loopback PostgreSQL cluster with permission to create databases and the PostgreSQL client tools on PATH. The drill uses two disposable databases and compares the schema, table counts, financial fixtures and immutable audit records. It also verifies that a failed backup publishes no archive.

```bash
TEST_PG_URL=postgres://postgres@127.0.0.1:5432/postgres npm run test:restore
```

See the [testing report](../TESTING_REPORT.md) for drill results. Production setup requires scheduling, protected storage, monitoring and an owner-approved retention policy. [PostgreSQL dump documentation](https://www.postgresql.org/docs/16/app-pgdump.html) · [PostgreSQL restore documentation](https://www.postgresql.org/docs/16/app-pgrestore.html)
