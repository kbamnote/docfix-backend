CREATE TABLE content_calendar (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  day DATE NOT NULL,
  slot SMALLINT NOT NULL CHECK (slot BETWEEN 1 AND 3),
  topic TEXT NOT NULL CHECK (length(topic) BETWEEN 2 AND 200),
  tool_slug TEXT NOT NULL,
  content_id UUID REFERENCES content_items(id),
  platform TEXT NOT NULL CHECK (length(platform) BETWEEN 2 AND 30),
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'skipped')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by UUID NOT NULL REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT content_calendar_day_slot UNIQUE (day, slot)
);
