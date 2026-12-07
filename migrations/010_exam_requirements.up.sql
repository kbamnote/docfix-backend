CREATE TABLE exam_requirements (
  slug TEXT PRIMARY KEY CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 100),
  working_version INTEGER NOT NULL DEFAULT 1 CHECK (working_version > 0),
  published_version INTEGER CHECK (published_version <= working_version),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE exam_requirement_versions (
  slug TEXT NOT NULL REFERENCES exam_requirements(slug),
  version INTEGER NOT NULL CHECK (version > 0),
  exam_name TEXT NOT NULL,
  organisation TEXT NOT NULL,
  source_url TEXT NOT NULL,
  notice_date DATE,
  opens_on DATE,
  closes_on DATE,
  photo JSONB NOT NULL,
  signature JSONB NOT NULL,
  submitted_by UUID NOT NULL REFERENCES users(id),
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_by UUID REFERENCES users(id),
  verified_at TIMESTAMPTZ,
  CHECK (opens_on IS NULL OR closes_on IS NULL OR opens_on <= closes_on),
  CHECK ((verified_by IS NULL) = (verified_at IS NULL)),
  CHECK (verified_by IS NULL OR verified_by <> submitted_by),
  PRIMARY KEY (slug, version)
);

ALTER TABLE exam_requirements ADD CONSTRAINT published_exam_version_fk
  FOREIGN KEY (slug, published_version) REFERENCES exam_requirement_versions(slug, version);
