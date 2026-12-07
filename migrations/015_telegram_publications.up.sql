CREATE TABLE telegram_publications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  content_id uuid NOT NULL REFERENCES content_items(id),
  content_version integer NOT NULL CHECK (content_version > 0),
  channel text NOT NULL CHECK (channel ~ '^[a-z][a-z0-9_]{4,31}$'),
  status text NOT NULL CHECK (status IN ('sending','published','retryable','failed','uncertain','blocked')),
  attempts integer NOT NULL CHECK (attempts BETWEEN 1 AND 3),
  retry_at timestamptz,
  message_id bigint,
  outcome text,
  actor_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (content_id, content_version, channel),
  CHECK ((status='published') = (message_id IS NOT NULL)),
  CHECK ((status='retryable') = (retry_at IS NOT NULL))
);
