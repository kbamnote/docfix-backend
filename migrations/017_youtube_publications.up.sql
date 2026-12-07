CREATE TABLE youtube_destination (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  channel_id text NOT NULL CHECK(channel_id ~ '^UC[A-Za-z0-9_-]{22}$'),
  refresh_token_enc text NOT NULL
);

CREATE TABLE youtube_publications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  content_id uuid NOT NULL REFERENCES content_items(id),
  content_version int NOT NULL CHECK(content_version > 0),
  channel_id text NOT NULL CHECK(channel_id ~ '^UC[A-Za-z0-9_-]{22}$'),
  asset_name text NOT NULL,
  asset_sha256 text NOT NULL CHECK(asset_sha256 ~ '^[a-f0-9]{64}$'),
  requested_visibility text NOT NULL CHECK(requested_visibility IN ('private','unlisted','public')),
  made_for_kids boolean NOT NULL,
  state text NOT NULL CHECK(state IN ('sending','uploaded','retryable','failed','uncertain','blocked')),
  attempts int NOT NULL CHECK(attempts BETWEEN 1 AND 3),
  retry_at timestamptz,
  video_id text CHECK(video_id ~ '^[A-Za-z0-9_-]{11}$'),
  actual_visibility text CHECK(actual_visibility IN ('private','unlisted','public')),
  outcome text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(content_id,content_version,channel_id),
  CHECK((state='uploaded') = (video_id IS NOT NULL)),
  CHECK((state='retryable') = (retry_at IS NOT NULL))
);
