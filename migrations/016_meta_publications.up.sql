CREATE TABLE meta_destinations (
  platform text PRIMARY KEY CHECK (platform IN ('facebook','instagram')),
  account_id text NOT NULL CHECK (account_id ~ '^[0-9]{1,32}$'),
  access_token_enc text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE meta_publications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  content_id uuid NOT NULL REFERENCES content_items(id),
  content_version int NOT NULL CHECK (content_version > 0),
  platform text NOT NULL CHECK (platform IN ('facebook','instagram')),
  account_id text NOT NULL CHECK (account_id ~ '^[0-9]{1,32}$'),
  image_url text,
  status text NOT NULL CHECK (status IN ('sending','waiting','retryable','published','failed','uncertain','blocked')),
  attempts int NOT NULL CHECK (attempts BETWEEN 1 AND 12),
  retry_at timestamptz,
  container_id text,
  remote_id text,
  post_url text,
  outcome text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (content_id, content_version, platform, account_id),
  CHECK ((platform='instagram') = (image_url IS NOT NULL)),
  CHECK ((status='published') = (remote_id IS NOT NULL)),
  CHECK ((status IN ('waiting','retryable')) = (retry_at IS NOT NULL))
);
