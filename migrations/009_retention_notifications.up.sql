ALTER TABLE users ADD COLUMN last_activity_at TIMESTAMPTZ;

CREATE TABLE notification_preferences (
  user_id UUID NOT NULL REFERENCES users(id),
  channel TEXT NOT NULL CHECK (channel IN ('email','push','whatsapp')),
  enabled BOOLEAN NOT NULL DEFAULT false,
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  quiet_start SMALLINT CHECK (quiet_start BETWEEN 0 AND 1439),
  quiet_end SMALLINT CHECK (quiet_end BETWEEN 0 AND 1439),
  weekly_cap SMALLINT NOT NULL DEFAULT 2 CHECK (weekly_cap BETWEEN 1 AND 7),
  consent_version UUID,
  confirmed_at TIMESTAMPTZ,
  requested_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((quiet_start IS NULL) = (quiet_end IS NULL)),
  CHECK (quiet_start IS NULL OR quiet_start <> quiet_end),
  PRIMARY KEY (user_id, channel)
);

CREATE TABLE notification_consents (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id),
  channel TEXT NOT NULL CHECK (channel IN ('email','push','whatsapp')),
  decision TEXT NOT NULL CHECK (decision IN ('requested','granted','revoked')),
  source TEXT NOT NULL CHECK (source IN ('preferences','confirmation','unsubscribe')),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX notification_consents_user_idx ON notification_consents(user_id, id);

CREATE TABLE notification_suppressions (
  channel TEXT NOT NULL CHECK (channel = 'email'),
  destination_digest TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('unsubscribe','operator')),
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (channel, destination_digest)
);

CREATE TABLE notification_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  channel TEXT NOT NULL CHECK (channel IN ('email','push','whatsapp')),
  event_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('confirmation','new','activated','inactive_7','inactive_15','inactive_30','premium','referral','partner')),
  consent_version UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','failed','suppressed')),
  attempts SMALLINT NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 4),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  first_attempt_at TIMESTAMPTZ,
  provider_id TEXT,
  result_code TEXT,
  accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, channel, event_key)
);
CREATE INDEX notification_deliveries_pending_idx ON notification_deliveries(next_attempt_at, id) WHERE status = 'pending';
CREATE INDEX notification_deliveries_user_idx ON notification_deliveries(user_id, channel, accepted_at DESC);
