-- Sign-in. Additive only.
-- Device accounts: the app generates a 256-bit secret on first launch and keeps it in secure storage.
-- We store only its SHA-256 hash, so a database leak cannot be used to sign in.
CREATE TABLE device_credentials (
  secret_hash  TEXT PRIMARY KEY CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform     TEXT NOT NULL CHECK (platform IN ('android','ios','web')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX device_credentials_user_idx ON device_credentials(user_id);

-- Email + password for staff, partners and affiliates (scrypt; parameters stored with the hash).
CREATE TABLE password_credentials (
  user_id        UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  password_hash  TEXT NOT NULL,
  failed_attempts INT NOT NULL DEFAULT 0,
  locked_until   TIMESTAMPTZ,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
