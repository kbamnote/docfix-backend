-- Phase 2 core schema. Non-destructive: only CREATE statements. All money in integer minor units (paise) as BIGINT.

CREATE TABLE users (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone           TEXT UNIQUE,
  email           TEXT UNIQUE,
  display_name    TEXT,
  country         TEXT NOT NULL DEFAULT 'IN',
  timezone        TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','deleted')),
  first_success_at TIMESTAMPTZ,          -- first successful tool operation (activation)
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE user_roles (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role    TEXT NOT NULL CHECK (role IN ('super_admin','finance_manager','marketing_manager','content_creator','support_executive','partner','affiliate','customer')),
  PRIMARY KEY (user_id, role)
);

-- Admin-configurable plans. Prices shown in apps come from the store; these are reference/web prices.
CREATE TABLE subscription_plans (
  id               TEXT PRIMARY KEY,                -- 'free','pro','business'
  name             TEXT NOT NULL,
  tier             INT  NOT NULL UNIQUE,            -- 0 free, 1 pro, 2 business
  ads_enabled      BOOLEAN NOT NULL,
  daily_ops_limit  INT,                             -- NULL = unlimited
  batch_limit      INT  NOT NULL,
  monthly_ai_credits INT NOT NULL,
  ocr_daily_limit  INT  NOT NULL,
  features         JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE store_products (
  product_id      TEXT PRIMARY KEY,                 -- e.g. docfix_pro_monthly
  plan_id         TEXT NOT NULL REFERENCES subscription_plans(id),
  period          TEXT NOT NULL CHECK (period IN ('monthly','yearly','one_time')),
  reference_price_minor BIGINT NOT NULL CHECK (reference_price_minor >= 0),
  currency        TEXT NOT NULL DEFAULT 'INR',
  credit_amount   INT  NOT NULL DEFAULT 0           -- for credit packs
);

CREATE TABLE entitlements (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id     TEXT NOT NULL REFERENCES subscription_plans(id),
  source      TEXT NOT NULL CHECK (source IN ('store','web','promo_referral','promo_partner','admin_grant')),
  source_ref  TEXT,                                  -- original_transaction_id / referral reward id
  starts_at   TIMESTAMPTZ NOT NULL,
  expires_at  TIMESTAMPTZ,                           -- NULL = no expiry (lifetime/admin)
  grace_until TIMESTAMPTZ,
  will_renew  BOOLEAN NOT NULL DEFAULT false,
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','billing_issue','expired','refunded','revoked')),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX entitlements_user_idx ON entitlements(user_id, status);
CREATE UNIQUE INDEX entitlements_store_ref_uniq ON entitlements(source, source_ref) WHERE source IN ('store','web');

CREATE TABLE billing_events (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider      TEXT NOT NULL CHECK (provider IN ('revenuecat','razorpay','stripe','easebuzz')),
  external_id   TEXT NOT NULL,                       -- provider event id → idempotency
  event_type    TEXT NOT NULL,
  environment   TEXT NOT NULL CHECK (environment IN ('sandbox','production')),
  user_id       UUID REFERENCES users(id),
  payload       JSONB NOT NULL,
  processed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, external_id)
);

CREATE TABLE purchase_transactions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users(id),
  provider        TEXT NOT NULL,
  store           TEXT,                              -- PLAY_STORE / APP_STORE / WEB
  transaction_id  TEXT NOT NULL,
  original_transaction_id TEXT,
  product_id      TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('initial','renewal','product_change','one_time','refund')),
  environment     TEXT NOT NULL CHECK (environment IN ('sandbox','production')),
  currency        TEXT NOT NULL,
  gross_minor     BIGINT NOT NULL,                   -- negative for refunds
  tax_minor       BIGINT NOT NULL DEFAULT 0,
  platform_fee_minor BIGINT NOT NULL DEFAULT 0,
  net_minor       BIGINT NOT NULL,                   -- gross - tax - platform fee
  period_months   INT,                               -- for MRR normalisation (1 or 12)
  occurred_at     TIMESTAMPTZ NOT NULL,
  UNIQUE (provider, transaction_id, kind)
);
CREATE INDEX purchase_tx_user_idx ON purchase_transactions(user_id);

CREATE TABLE credit_ledger (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id),
  delta       INT NOT NULL,
  reason      TEXT NOT NULL CHECK (reason IN ('referral_reward','rewarded_ad','credit_pack','plan_allocation','admin_adjust','reversal','usage')),
  ref         TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (reason, ref)
);
CREATE INDEX credit_ledger_user_idx ON credit_ledger(user_id);

CREATE TABLE ad_reward_events (
  transaction_id TEXT PRIMARY KEY,                   -- AdMob SSV transaction_id → replay protection
  user_id        UUID NOT NULL REFERENCES users(id),
  ad_unit        TEXT NOT NULL,
  reward_item    TEXT NOT NULL,
  reward_amount  INT  NOT NULL,
  granted        BOOLEAN NOT NULL,
  reject_reason  TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Partners (print shops, CSCs…) and affiliates (creators) share one table: same codes, ledger, payouts.
CREATE TABLE promoters (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind           TEXT NOT NULL CHECK (kind IN ('partner','affiliate')),
  user_id        UUID NOT NULL UNIQUE REFERENCES users(id),
  code           TEXT NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9]{4,16}$'),
  business_name  TEXT NOT NULL,
  owner_name     TEXT NOT NULL,
  category       TEXT NOT NULL,
  city           TEXT NOT NULL,
  state          TEXT NOT NULL,
  country        TEXT NOT NULL DEFAULT 'IN',
  address        TEXT,
  gstin          TEXT,
  channel_url    TEXT,                                -- affiliates: YouTube/Telegram link
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','suspended')),
  approved_by    UUID REFERENCES users(id),
  approved_at    TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Payout details kept apart from the profile so fewer roles can read them.
CREATE TABLE promoter_payout_details (
  promoter_id    UUID PRIMARY KEY REFERENCES promoters(id) ON DELETE CASCADE,
  method         TEXT NOT NULL CHECK (method IN ('upi','bank')),
  details_masked TEXT NOT NULL,                       -- e.g. "UPI ****@okhdfc"; full details live in the payout provider
  provider_ref   TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Commission programs need explicit admin approval before they become active.
CREATE TABLE commission_programs (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  promoter_id        UUID NOT NULL REFERENCES promoters(id),
  percent_bps        INT NOT NULL DEFAULT 0 CHECK (percent_bps BETWEEN 0 AND 5000),   -- 1500 = 15%
  recurring          BOOLEAN NOT NULL DEFAULT false,
  recurring_months   INT,                                                              -- NULL = forever
  fixed_per_activation_minor BIGINT NOT NULL DEFAULT 0 CHECK (fixed_per_activation_minor >= 0),
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','ended')),
  approved_by        UUID REFERENCES users(id),
  valid_from         TIMESTAMPTZ,
  valid_to           TIMESTAMPTZ,
  created_by         UUID NOT NULL REFERENCES users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX commission_programs_one_active ON commission_programs(promoter_id) WHERE status = 'active';

CREATE TABLE campaigns (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name          TEXT NOT NULL,
  objective     TEXT,
  channel       TEXT NOT NULL,
  country       TEXT NOT NULL DEFAULT 'IN',
  language      TEXT NOT NULL DEFAULT 'en',
  utm_source    TEXT NOT NULL,
  utm_medium    TEXT NOT NULL,
  utm_campaign  TEXT NOT NULL UNIQUE,
  utm_content   TEXT,
  utm_term      TEXT,
  promoter_id   UUID REFERENCES promoters(id),
  landing_path  TEXT NOT NULL DEFAULT '/',
  starts_on     DATE,
  ends_on       DATE,
  planned_budget_minor BIGINT NOT NULL DEFAULT 0,
  owner_id      UUID REFERENCES users(id),
  status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','paused','ended')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One attribution per user (first-touch). `confidence` separates confirmed from self-reported.
CREATE TABLE user_attributions (
  user_id       UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  source        TEXT NOT NULL CHECK (source IN ('referral','partner','affiliate','campaign','organic','unattributed')),
  referrer_user_id UUID REFERENCES users(id),
  promoter_id   UUID REFERENCES promoters(id),
  campaign_id   UUID REFERENCES campaigns(id),
  utm           JSONB NOT NULL DEFAULT '{}'::jsonb,
  confidence    TEXT NOT NULL CHECK (confidence IN ('confirmed','self_reported','unavailable')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (referrer_user_id IS NULL OR referrer_user_id <> user_id)
);
CREATE INDEX user_attr_promoter_idx ON user_attributions(promoter_id);
CREATE INDEX user_attr_referrer_idx ON user_attributions(referrer_user_id);

CREATE TABLE referral_codes (
  user_id  UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code     TEXT NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9]{6,12}$')
);

CREATE TABLE referral_events (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  referrer_id     UUID NOT NULL REFERENCES users(id),
  referred_id     UUID NOT NULL UNIQUE REFERENCES users(id),   -- a user can be referred once
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','qualified','rejected','under_review','reversed')),
  risk_score      INT NOT NULL DEFAULT 0,
  risk_reasons    TEXT[] NOT NULL DEFAULT '{}',
  qualified_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (referrer_id <> referred_id)
);
CREATE INDEX referral_events_referrer_idx ON referral_events(referrer_id, status);

CREATE TABLE referral_rewards (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID NOT NULL REFERENCES users(id),
  tier_count    INT  NOT NULL,                         -- milestone reached (1,3,5,10,25)
  reward_type   TEXT NOT NULL CHECK (reward_type IN ('credits','pro_days')),
  amount        INT  NOT NULL,
  status        TEXT NOT NULL DEFAULT 'granted' CHECK (status IN ('granted','reversed','expired')),
  expires_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, tier_count)                         -- each milestone rewarded once
);

-- Promoter activations: verified when an attributed user completes a first successful tool operation.
CREATE TABLE promoter_activations (
  user_id     UUID PRIMARY KEY REFERENCES users(id),
  promoter_id UUID NOT NULL REFERENCES promoters(id),
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE commission_ledger (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  promoter_id        UUID NOT NULL REFERENCES promoters(id),
  program_id         UUID NOT NULL REFERENCES commission_programs(id),
  purchase_tx_id     UUID REFERENCES purchase_transactions(id),
  activation_user_id UUID REFERENCES users(id),
  kind               TEXT NOT NULL CHECK (kind IN ('subscription','activation','reversal')),
  gross_minor        BIGINT NOT NULL,
  tax_minor          BIGINT NOT NULL,
  platform_fee_minor BIGINT NOT NULL,
  net_minor          BIGINT NOT NULL,
  percent_bps        INT NOT NULL,
  amount_minor       BIGINT NOT NULL,                     -- negative for reversals
  currency           TEXT NOT NULL DEFAULT 'INR',
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','under_review','approved','rejected','reversed','paid')),
  eligible_after     TIMESTAMPTZ NOT NULL,                -- refund holding period
  reverses_id        UUID REFERENCES commission_ledger(id),
  payout_id          UUID,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (purchase_tx_id, kind),
  UNIQUE (activation_user_id, kind),
  UNIQUE (reverses_id)
);
CREATE INDEX commission_ledger_promoter_idx ON commission_ledger(promoter_id, status);

CREATE TABLE payouts (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  promoter_id   UUID NOT NULL REFERENCES promoters(id),
  amount_minor  BIGINT NOT NULL CHECK (amount_minor > 0),
  currency      TEXT NOT NULL DEFAULT 'INR',
  status        TEXT NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval','approved','paid','cancelled')),
  created_by    UUID NOT NULL REFERENCES users(id),
  approved_by   UUID REFERENCES users(id),
  paid_reference TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_at   TIMESTAMPTZ,
  paid_at       TIMESTAMPTZ,
  CHECK (approved_by IS NULL OR approved_by <> created_by)   -- maker-checker
);
ALTER TABLE commission_ledger ADD CONSTRAINT commission_payout_fk FOREIGN KEY (payout_id) REFERENCES payouts(id);
CREATE UNIQUE INDEX payouts_one_open_per_promoter ON payouts(promoter_id) WHERE status IN ('pending_approval','approved');

CREATE TABLE analytics_events (
  event_id    UUID PRIMARY KEY,                           -- client-generated → dedup
  name        TEXT NOT NULL,
  user_id     UUID REFERENCES users(id),
  anon_id     TEXT,
  platform    TEXT NOT NULL CHECK (platform IN ('web','android','ios','server')),
  props       JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX analytics_events_name_time_idx ON analytics_events(name, occurred_at);

CREATE TABLE landing_events (
  id          BIGSERIAL PRIMARY KEY,
  code        TEXT NOT NULL,
  event       TEXT NOT NULL CHECK (event IN ('scan','store_redirect','manual_code_shown')),
  platform    TEXT NOT NULL CHECK (platform IN ('android','ios','desktop')),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX landing_events_code_idx ON landing_events(code, event);

CREATE TABLE support_tickets (
  id           BIGSERIAL PRIMARY KEY,
  user_id      UUID REFERENCES users(id),
  contact_email TEXT,
  category     TEXT NOT NULL CHECK (category IN ('bug','subscription','refund','account','feature','partner','other')),
  priority     TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  description  TEXT NOT NULL CHECK (length(description) BETWEEN 10 AND 5000),
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','waiting_for_customer','resolved','closed')),
  assigned_to  UUID REFERENCES users(id),
  resolution_notes TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE fraud_cases (
  id          BIGSERIAL PRIMARY KEY,
  subject     TEXT NOT NULL CHECK (subject IN ('referral','promoter_activation','ad_reward','commission','payout','registration')),
  subject_ref TEXT NOT NULL,
  score       INT NOT NULL,
  reasons     TEXT[] NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','cleared','confirmed')),
  reviewed_by UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (subject, subject_ref)
);

CREATE TABLE app_settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_by UUID REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Append-only audit log: updates and deletes are blocked by trigger.
CREATE TABLE audit_logs (
  id          BIGSERIAL PRIMARY KEY,
  actor_id    UUID REFERENCES users(id),
  action      TEXT NOT NULL,
  entity      TEXT NOT NULL,
  entity_id   TEXT,
  details     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE FUNCTION audit_logs_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_logs is append-only'; END $$;
CREATE TRIGGER audit_logs_no_update BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION audit_logs_immutable();

-- Seed reference data (configurable later via admin).
INSERT INTO subscription_plans (id, name, tier, ads_enabled, daily_ops_limit, batch_limit, monthly_ai_credits, ocr_daily_limit, features) VALUES
 ('free',     'Free',     0, true,  20,   1,   5,   3, '{"advanced_pdf":false,"premium_templates":false}'),
 ('pro',      'Pro',      1, false, NULL, 25,  100, 50, '{"advanced_pdf":true,"premium_templates":true}'),
 ('business', 'Business', 2, false, NULL, 100, 300, 200, '{"advanced_pdf":true,"premium_templates":true,"business_tools":true,"priority":true}');

INSERT INTO store_products (product_id, plan_id, period, reference_price_minor) VALUES
 ('docfix_pro_monthly',      'pro',      'monthly', 14900),
 ('docfix_pro_yearly',       'pro',      'yearly',  99900),
 ('docfix_business_monthly', 'business', 'monthly', 29900),
 ('docfix_business_yearly',  'business', 'yearly', 199900);

INSERT INTO app_settings (key, value) VALUES
 ('referral_tiers', '[{"count":1,"type":"credits","amount":5},{"count":3,"type":"pro_days","amount":3},{"count":5,"type":"pro_days","amount":7},{"count":10,"type":"pro_days","amount":15},{"count":25,"type":"pro_days","amount":30}]'),
 ('referral_rules', '{"max_qualified_per_referrer_per_day":10,"review_score_threshold":50,"reward_expiry_days":90}'),
 ('ad_rewards', '{"daily_cap_per_user":5,"credits_per_reward":1}'),
 ('commission_rules', '{"holding_days":30,"min_payout_minor":50000}'),
 ('marketing_budget', '{"month_total_minor":1000000,"allocations":{"google_app_campaigns":350000,"micro_influencers":250000,"seo_content":150000,"meta_ads":100000,"print_qr_materials":100000,"other":50000}}');
