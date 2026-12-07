CREATE TABLE search_performance (
  property text NOT NULL,
  source text NOT NULL CHECK (source IN ('imported', 'verified')),
  search_day date NOT NULL,
  search_query text NOT NULL CHECK (length(search_query) BETWEEN 1 AND 255),
  page text NOT NULL CHECK (length(page) <= 1024),
  clicks bigint NOT NULL CHECK (clicks >= 0),
  impressions bigint NOT NULL CHECK (impressions >= clicks),
  position numeric(9,4) NOT NULL CHECK (position >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (property, source, search_day, search_query, page)
);
