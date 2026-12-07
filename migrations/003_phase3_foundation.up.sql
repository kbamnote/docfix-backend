-- Phase 3 foundation. Additive only: new columns are nullable/defaulted, new tables only.

-- TOTP two-factor for privileged accounts. The secret is stored encrypted (AES-256-GCM, key from env).
ALTER TABLE password_credentials ADD COLUMN totp_secret_enc TEXT;
ALTER TABLE password_credentials ADD COLUMN totp_enabled_at TIMESTAMPTZ;
ALTER TABLE password_credentials ADD COLUMN totp_last_step BIGINT;          -- replay protection

-- AI providers. API keys are NEVER stored here: api_key_env names the environment variable holding the key.
CREATE TABLE ai_providers (
  id            TEXT PRIMARY KEY CHECK (id ~ '^[a-z0-9_-]{2,40}$'),
  kind          TEXT NOT NULL CHECK (kind IN ('anthropic','openai','mock')),
  model         TEXT NOT NULL,
  api_key_env   TEXT CHECK (api_key_env ~ '^[A-Z][A-Z0-9_]{2,60}$'),
  capabilities  TEXT[] NOT NULL DEFAULT '{text}',
  -- Prices in paise per million tokens (integer; admin enters the provider's current list price).
  input_paise_per_mtok  BIGINT NOT NULL CHECK (input_paise_per_mtok >= 0),
  output_paise_per_mtok BIGINT NOT NULL CHECK (output_paise_per_mtok >= 0),
  priority      INT NOT NULL DEFAULT 100,           -- lower = tried first
  tier          TEXT NOT NULL DEFAULT 'standard' CHECK (tier IN ('economy','standard','premium')),
  enabled       BOOLEAN NOT NULL DEFAULT false,
  daily_budget_minor   BIGINT NOT NULL DEFAULT 0 CHECK (daily_budget_minor >= 0),
  monthly_budget_minor BIGINT NOT NULL DEFAULT 0 CHECK (monthly_budget_minor >= 0),
  max_output_tokens INT NOT NULL DEFAULT 1500 CHECK (max_output_tokens BETWEEN 16 AND 16000),
  timeout_ms    INT NOT NULL DEFAULT 30000 CHECK (timeout_ms BETWEEN 1000 AND 120000),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every AI call (success or failure) is metered. Cost in milli-paise (1/1000 paisa) to keep small calls exact.
CREATE TABLE ai_usage (
  id            BIGSERIAL PRIMARY KEY,
  provider_id   TEXT NOT NULL REFERENCES ai_providers(id),
  purpose       TEXT NOT NULL,                      -- e.g. content_studio
  actor_id      UUID REFERENCES users(id),
  input_tokens  INT NOT NULL DEFAULT 0,
  output_tokens INT NOT NULL DEFAULT 0,
  cost_millipaise BIGINT NOT NULL DEFAULT 0 CHECK (cost_millipaise >= 0),
  ok            BOOLEAN NOT NULL,
  error         TEXT,
  latency_ms    INT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ai_usage_provider_time_idx ON ai_usage(provider_id, created_at);
CREATE INDEX ai_usage_time_idx ON ai_usage(created_at);

-- Marketing content (AI-generated or written by staff). Nothing is public until approved.
CREATE TABLE content_items (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  format       TEXT NOT NULL,                       -- reel_script, caption, blog, whatsapp, …
  platform     TEXT NOT NULL,
  language     TEXT NOT NULL,
  tool_slugs   TEXT[] NOT NULL,
  objective    TEXT,
  style        TEXT,
  duration_s   INT,
  title        TEXT NOT NULL,
  body         TEXT NOT NULL,
  hashtags     TEXT[] NOT NULL DEFAULT '{}',
  source       TEXT NOT NULL CHECK (source IN ('ai','human')),
  provider_id  TEXT REFERENCES ai_providers(id),
  claim_issues JSONB NOT NULL DEFAULT '[]'::jsonb,  -- output of the claim checker
  status       TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','approved','rejected','archived')),
  created_by   UUID NOT NULL REFERENCES users(id),
  reviewed_by  UUID REFERENCES users(id),
  review_note  TEXT,
  version      INT NOT NULL DEFAULT 1,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX content_items_status_idx ON content_items(status, created_at DESC);

CREATE TABLE content_revisions (
  content_id UUID NOT NULL REFERENCES content_items(id) ON DELETE CASCADE,
  version    INT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  hashtags   TEXT[] NOT NULL,
  edited_by  UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (content_id, version)
);

INSERT INTO app_settings (key, value) VALUES
 ('ai_global', '{"emergency_stop":false,"daily_cap_minor":10000,"monthly_cap_minor":200000}'),
 ('automation_mode', '"ai_assisted"')
ON CONFLICT (key) DO NOTHING;

-- Example provider rows, DISABLED until an admin adds a key and confirms current prices.
INSERT INTO ai_providers (id, kind, model, api_key_env, input_paise_per_mtok, output_paise_per_mtok, priority, tier, enabled, daily_budget_minor, monthly_budget_minor) VALUES
 ('anthropic-economy', 'anthropic', 'claude-haiku-5-5', 'ANTHROPIC_API_KEY', 0, 0, 10, 'economy', false, 5000, 100000),
 ('openai-economy',    'openai',    'set-model-name',   'OPENAI_API_KEY',    0, 0, 20, 'economy', false, 5000, 100000);
