CREATE TABLE business_report_deliveries (
  cadence text NOT NULL CHECK (cadence IN ('daily','weekly','monthly','quarterly','annual')),
  start_day date NOT NULL,
  end_day date NOT NULL CHECK (end_day >= start_day),
  destination_key text NOT NULL CHECK (destination_key ~ '^[a-f0-9]{64}$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  next_attempt_at timestamptz NOT NULL,
  retry_until timestamptz NOT NULL,
  attachment bytea,
  PRIMARY KEY (cadence, start_day, destination_key)
);
