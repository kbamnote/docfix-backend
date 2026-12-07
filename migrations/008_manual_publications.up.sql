CREATE TABLE content_publications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  content_id UUID NOT NULL REFERENCES content_items(id),
  content_version INTEGER NOT NULL CHECK (content_version > 0),
  platform TEXT NOT NULL,
  post_url TEXT NOT NULL UNIQUE,
  utm_campaign TEXT NOT NULL CHECK (utm_campaign ~ '^[a-z0-9]+(_[a-z0-9]+)*$' AND length(utm_campaign) <= 64),
  recorded_by UUID NOT NULL REFERENCES users(id),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX content_publications_history_idx ON content_publications(content_id, recorded_at DESC);
