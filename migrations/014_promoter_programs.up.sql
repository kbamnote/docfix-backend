CREATE TABLE promoter_scripts (
  content_id uuid PRIMARY KEY REFERENCES content_items(id),
  content_version integer NOT NULL CHECK (content_version > 0),
  active boolean NOT NULL DEFAULT true,
  released_at timestamptz NOT NULL DEFAULT now(),
  released_by uuid NOT NULL REFERENCES users(id)
);
CREATE INDEX campaigns_promoter_idx ON campaigns (promoter_id, created_at DESC, id) WHERE promoter_id IS NOT NULL;
CREATE INDEX user_attributions_campaign_promoter_idx ON user_attributions (campaign_id, promoter_id) WHERE campaign_id IS NOT NULL;
