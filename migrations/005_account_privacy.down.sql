DROP INDEX auth_sessions_user_idx;
DROP INDEX support_tickets_user_idx;
DROP INDEX analytics_events_user_idx;
ALTER TABLE users DROP COLUMN deleted_at;
