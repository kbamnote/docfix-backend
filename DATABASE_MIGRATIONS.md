# Database migrations

PostgreSQL 15+ (tested on 16). Plain SQL files in `apps/api/migrations/NNN_name.{up,down}.sql`, applied in order by
`apps/api/src/db/migrate.ts`; each runs in one transaction and is recorded in `schema_migrations`.

| # | Name | Type | Contents |
|---|---|---|---|
| 001 | phase2_core | Additive (new tables only) | users, roles, plans, store products, entitlements, billing events, purchase transactions, credit ledger, ad rewards, promoters (+ payout details, programs, activations), campaigns, attributions, referral codes/events/rewards, commission ledger, payouts, analytics & landing events, support tickets, fraud cases, settings, append-only audit log; seed plans, products, settings |
| 002 | auth | Additive | device_credentials (SHA-256 of device secret), password_credentials (scrypt, lockout) |
| 003 | phase3_foundation | Additive (nullable columns, new tables) | TOTP columns on password_credentials; ai_providers (keys referenced by env name only), ai_usage (milli-paise), content_items, content_revisions; settings ai_global, automation_mode. Verified on a database with existing data (counts unchanged). |

| 004 | auth_sessions | Additive | Adds the account session version and the hashed refresh-session table. |

| 005 | account_privacy | Additive | Adds the account deletion timestamp and indexes for account-linked support, analytics, and session records. |

| 006 | content_library | Additive | Adds a unique nullable key for starter drafts. Rolling it back retains content and revisions. Rerunning the seed after reapply restores the metadata on the same draft IDs. |

| 007 | content_calendar | Additive | Creates a separate planning table with unique date and slot pairs. Rollback removes calendar plans and retains linked Content Studio drafts. |

| 008 | manual_publications | Additive | Records manually posted URLs, version and attribution tags separately from the content item. Rollback removes publication records and retains drafts, revisions and audit entries. |

| 009 | retention_notifications | Additive | Adds last activity time, notification preferences, consent history, hashed suppression entries, and delivery jobs. Rollback removes these notification records. |

| 010 | exam_requirements | Additive | Adds the exam catalog and versioned requirements, with a separate published revision pointer. Rollback removes the catalog. |

| 011 | growth_reporting | Additive | Adds explicit growth analytics consent and UTC tool activity days for opted-in accounts. Rollback removes those analytics records. |

| 012 | marketing_budget | Additive | Adds monthly category plans and recorded expenses. Rollback removes those new tables and preserves legacy data and audit logs. |

| 013 | business_reports | Additive | Adds scheduled-report delivery history and optional retry attachments. Rollback removes that history. Pause the worker before rollback. |

| 014 | promoter_programs | Additive | Adds script release records and campaign lookup indexes. Existing campaigns, assignments and financial history survive rollback. |

| 015 | telegram_publications | Additive | Adds Telegram delivery records and version/channel duplicate protection. Down removes only this table. Disable official publishing and preserve delivery history before rollback. |

Phase 1 had no database, so nothing existing is altered.

## Procedure (production)
1. **Back up first.** Run `npm run db:backup` with the documented libpq connection settings. See the [recovery runbook](docs/RUNBOOK.md).
2. `npm run migrate`
3. Verify: `psql "$DATABASE_URL" -c "select * from schema_migrations"`
4. First run only: `npm run create-admin -- owner@yourdomain`, then sign in and change the password.

## Rollback
`npm run migrate:down` reverts **only the latest** migration. `001.down` drops all Phase 2 tables (destructive);
recover from the archive in a separate database using the [recovery runbook](docs/RUNBOOK.md).
Rule: never edit an applied migration. Write a new one. Tested: 002 down → up round-trip keeps 001 data intact.

Rolling back 004 discards issued sessions and account revocation versions. Roll back the API with the schema and rotate the JWT signing key so previously revoked JWTs stay invalid.

Rolling back 005 removes the timestamp and indexes. Account anonymisation is permanent and no credentials are restored by the down migration.

## Money columns
All amounts `BIGINT` paise; parsed into JS numbers with a safe-integer guard (`db/pool.ts`). Basis points are `INT`.
Money-changing operations run in `SERIALIZABLE` transactions with retry on serialization conflicts.

Migration 016 adds meta_destinations and meta_publications. Back up encrypted configuration and delivery history before rolling back. The down migration drops only these two tables.

Migration 017 adds youtube_destination and youtube_publications. Down drops only these tables. Disconnect the integration and preserve encrypted configuration and upload history before rollback.

Migration 018 adds search_performance. Down removes only the search observations. Preserve any required data before rollback.
