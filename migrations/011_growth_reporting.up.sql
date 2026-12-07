CREATE TABLE growth_analytics_consent (
  user_id UUID PRIMARY KEY REFERENCES users(id),
  enabled BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE growth_daily_activity (
  user_id UUID NOT NULL REFERENCES users(id),
  day DATE NOT NULL,
  PRIMARY KEY (user_id, day)
);
CREATE INDEX growth_daily_activity_day_idx ON growth_daily_activity(day, user_id);
