CREATE TABLE marketing_budget_plans (
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  category text NOT NULL CHECK (category IN ('google_app_campaigns','micro_influencers','seo_content','meta_ads','print_qr_materials','other')),
  planned_minor bigint NOT NULL CHECK (planned_minor BETWEEN 0 AND 1000000000000),
  PRIMARY KEY (month, category)
);

CREATE TABLE marketing_expenses (
  id uuid PRIMARY KEY,
  expense_date date NOT NULL,
  category text NOT NULL CHECK (category IN ('google_app_campaigns','micro_influencers','seo_content','meta_ads','print_qr_materials','other')),
  amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 1000000000000),
  description text NOT NULL CHECK (length(description) BETWEEN 1 AND 240),
  campaign_id uuid REFERENCES campaigns(id),
  partner_id uuid REFERENCES promoters(id),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX marketing_expenses_date_idx ON marketing_expenses (expense_date DESC, created_at DESC, id);
