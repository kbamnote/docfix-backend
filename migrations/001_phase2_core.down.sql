-- Rollback for 001. DESTRUCTIVE for Phase 2 data: take a pg_dump first (see DATABASE_MIGRATIONS.md).
DROP TABLE IF EXISTS audit_logs, app_settings, fraud_cases, support_tickets, landing_events, analytics_events,
  commission_ledger, payouts, promoter_activations, referral_rewards, referral_events, referral_codes,
  user_attributions, campaigns, commission_programs, promoter_payout_details, promoters, ad_reward_events,
  credit_ledger, purchase_transactions, billing_events, entitlements, store_products, subscription_plans,
  user_roles, users CASCADE;
DROP FUNCTION IF EXISTS audit_logs_immutable();
