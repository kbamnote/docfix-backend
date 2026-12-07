ALTER TABLE users ADD COLUMN deleted_at TIMESTAMPTZ;
CREATE INDEX analytics_events_user_idx ON analytics_events(user_id) WHERE user_id IS NOT NULL;
CREATE INDEX support_tickets_user_idx ON support_tickets(user_id) WHERE user_id IS NOT NULL;
CREATE INDEX auth_sessions_user_idx ON auth_sessions(user_id);
