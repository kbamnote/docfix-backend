/** Allowed analytics event names (§17). Documented in MARKETING_ANALYTICS.md. Unknown names are rejected. */
export const EVENT_NAMES = [
  'first_open', 'onboarding_completed', 'tool_viewed', 'tool_started', 'tool_completed', 'tool_failed', 'file_exported',
  'website_tool_completed', 'app_download_clicked', 'registration_completed', 'paywall_viewed', 'subscription_started',
  'subscription_renewed', 'subscription_cancelled', 'subscription_refunded', 'rewarded_ad_completed', 'referral_link_shared',
  'referral_qualified', 'partner_activation_verified', 'affiliate_activation_verified',
] as const;
export type EventName = (typeof EVENT_NAMES)[number];
