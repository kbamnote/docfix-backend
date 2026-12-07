DROP TABLE IF EXISTS content_revisions, content_items, ai_usage, ai_providers;
DELETE FROM app_settings WHERE key IN ('ai_global','automation_mode');
ALTER TABLE password_credentials DROP COLUMN IF EXISTS totp_secret_enc, DROP COLUMN IF EXISTS totp_enabled_at, DROP COLUMN IF EXISTS totp_last_step;
