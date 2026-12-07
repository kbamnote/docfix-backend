# DocFix API v1 reference

Base URL: `API_URL` (e.g. `https://api.docfix.ai`). JSON in and out. Errors: `{ "error": "<code>", "message": "…" }`.
Auth: `Authorization: Bearer <access_token>` (HS256 JWT, 1 h). Roles are read from the database on every request,
so a role change applies immediately. Money is always **integer paise** (`*_minor`). Rate limit: 120 requests per minute by default, keyed by IPv4 address or IPv6 /64. Route-specific limits apply where listed. Limits are shared across API instances when REDIS_URL is configured. Exhausted limits return 429 with Retry-After. If configured Redis fails during a request, the API returns 500 until the store recovers.

The Next.js 16 web client reads `NEXT_PUBLIC_API_URL` at build time. For local browser tests, set it to the test API origin before building and include the web origin in the API’s `WEB_ORIGINS`. The web Content Security Policy allows connections to the origin of `NEXT_PUBLIC_API_URL`. Configure the URL at build time along with any optional analytics ID.

API operators can find backup, restore and incident procedures in the [recovery runbook](docs/RUNBOOK.md).

## Sign-in
| Method & path | Guard | Purpose |
|---|---|---|
| `POST /v1/auth/device` `{device_secret, platform}` | 10/min | App sign-in. The app generates a 256-bit base64url secret once and keeps it in Keystore/Keychain. Same secret → same account. Server stores only SHA-256. |
| `POST /v1/auth/signup` `{email, password, display_name?}` | 10/min | Email account (partners, affiliates, staff). Password ≥ 10 chars, scrypt-hashed. |
| `POST /v1/auth/login` `{email, password}` | 10/min | 5 failures → 15-minute lock (423). |
| `POST /v1/me/password` `{current_password, new_password}` | signed in | |
| `GET /v1/me` | signed in | `{id, roles, promoter_id}` |

Successful device sign-in, signup and login also return `refresh_token`, `refresh_expires_at` and `mfa`. Access tokens expire after one hour. Refresh sessions expire 30 days after sign-in and preserve the session’s MFA status.

| Method & path | Guard | Purpose |
|---|---|---|
| `POST /v1/auth/refresh` `{refresh_token}` | refresh token, 60/min | Returns a new access token and replacement refresh token. Persist both together. A used, expired or revoked refresh token returns `401 invalid_refresh_token`. |
| `POST /v1/auth/sign-out` | signed in | Revokes the current session, including its access and refresh tokens. Legacy access-only clients clear the token locally. |
| `POST /v1/auth/sign-out-everywhere` | signed in, 10/min | Revokes all sessions for the caller, including legacy access tokens. |

A successful password change also revokes all sessions. Sign in again afterward. Clients should serialize refresh requests for each session. If a successful refresh response is lost and the previous token has already been consumed, sign in again.

## Account privacy

| Method & path | Guard | Purpose |
|---|---|---|
| `GET /v1/me/export` | signed in, 10/min | Downloads `docfix-account.json` with `Cache-Control: no-store`. Includes profile, roles, device activity, billing summaries, entitlements, credits, rewards, referrals, linked analytics and support records, and owned promoter and payout summaries. The schema version is `1`. |
| `DELETE /v1/me` `{"confirm":true}` | signed in, 10/min | Anonymises the account and revokes sign-in credentials and sessions atomically. Returns `204`. Enrolled 2FA requires a two-factor session. Transfer the last active super-admin role before deleting that account. |

Exports use the signed-in user ID and omit credentials, raw provider events, internal audit data and identities of referred customers. Account deletion leaves store subscription management with the original store. A later device sign-in can create a fresh account.

## Customer
| `GET /v1/me/entitlement` | signed in | Effective plan (highest valid tier), source, expiry, grace flag, plan limits, credit balance. **Use for gating; never trust client state.** |
|---|---|---|
| `GET /v1/me/referral` | signed in | Own code, share URL, QR URL, pending/successful counts, rewards. |
| `POST /v1/me/attribution` `{ref? , partner?, utm?, confidence}` | signed in | Once per user, before first successful operation. `confidence`: `confirmed` (install referrer/deep link) or `self_reported` (typed). |
| `POST /v1/me/tool-success` `{tool}` | signed in, 60/min | First call activates the user → qualifies referral / verifies partner activation. Client-reported (tools run on-device); see REFERRAL_SYSTEM.md → limits. |

## Promoters (partners and affiliates)
| `POST /v1/promoters/register` | signed in | Application (status `pending`). Code: `P`/`A` + 6 chars. |
|---|---|---|
| `GET /v1/promoters/application` | signed in | Own application status. |
| `GET /v1/promoters/me` | approved promoter | Own aggregates only (no customer identities), link and QR URL. |
| `GET /v1/promoters/me/commissions?page=` | approved promoter | Own ledger lines. |

## Webhooks and callbacks (server-to-server)
| `POST /v1/webhooks/revenuecat` | `Authorization: Bearer $REVENUECAT_WEBHOOK_SECRET` | Idempotent by event id. Always 200 for duplicates. |
|---|---|---|
| `POST /v1/webhooks/razorpay` | `X-Razorpay-Signature` HMAC | Recorded only; fulfilment disabled (see PAYMENT_INTEGRATION.md). |
| `GET /v1/admob/ssv?…&signature=&key_id=` | ECDSA (Google keys) | Rewarded ad callback; set as SSV URL in AdMob. |

## Public tracking
| `POST /v1/track/landing` `{code, event, platform}` | 30/min | QR scan / store redirect / manual-code events. |
|---|---|---|
| `POST /v1/events` `{event_id, name, platform, occurred_at, props}` | 60/min | Allow-listed names; dedup by `event_id`; PII-looking keys rejected. |
| `POST /v1/support/tickets` `{category, description, contact_email?}` | 5/10 min | Optional auth. Card/account numbers rejected. |

## Admin (permission in brackets)
| Path | Permission |
|---|---|
| `POST /v1/admin/users/:id/roles {role, action}` | users.manage (super admin). Partner/affiliate roles follow approval; no self-removal of super admin. |
| `GET /v1/admin/promoters?status=&page=` | promoters.read |
| `POST /v1/admin/promoters/:id/status {approved\|rejected\|suspended}` | promoters.approve |
| `PUT /v1/admin/promoters/:id/payout-details {method, details_masked, provider_ref?}` | commissions.manage. Store only masked details; full details stay with the payout provider. |
| `POST /v1/admin/promoters/:id/programs {percent_bps, recurring, recurring_months?, fixed_per_activation_minor, valid_from?, valid_to?}` | commissions.manage. Creates a **draft**. |
| `POST /v1/admin/programs/:id/approve` | commission_programs.approve (super admin). Ends the previous active program. |
| `POST /v1/admin/commissions/approve-eligible {promoter_id?}` | commissions.manage. Only past the holding period. |
| `GET /v1/admin/payouts` · `POST /v1/admin/payouts {promoter_id}` | commissions.read · payouts.create |
| `POST /v1/admin/payouts/:id/approve` · `/cancel` | payouts.approve (must differ from creator) |
| `POST /v1/admin/payouts/:id/mark-paid {reference}` | payouts.mark_paid (bank/UPI UTR). Records only; moves no money. |
| `GET /v1/admin/fraud-cases` · `POST /v1/admin/referrals/:id/approve` · `/reverse {reason}` | fraud.review |
| `POST /v1/admin/campaigns` · `GET /v1/admin/campaigns` | campaigns.manage · campaigns.read |
| `GET /v1/admin/overview` | revenue.read. Each figure has a `sources` label (verified / derived / unavailable). |
| `POST /v1/admin/simulate` | revenue.read. Output labelled HYPOTHETICAL. |
| `GET /v1/admin/audit?entity=&page=` | audit.read |
| `GET /v1/admin/support/tickets` · `PATCH /v1/admin/support/tickets/:id` | support.read · support.manage |

## Growth and revenue

- `GET /v1/admin/growth` requires `growth.read`. Set `from` and `to` to inclusive UTC dates up to 366 days. Optional filters are `platform`, `channel`, `partner` UUID and `currency` (default INR). Returns metrics with source labels, mature cohorts, filter options and aggregate channel and partner contribution.
- `GET /v1/me/analytics-consent` returns the signed-in account’s consent choice, defaulting to disabled. `PUT /v1/me/analytics-consent` accepts `{enabled: boolean}`. Disabling removes stored cohort activity. The existing tool-success endpoint records UTC activity days only when enabled.

See [growth and revenue definitions](GROWTH_REPORTING.md).

## Exam requirements

| Method & path | Guard | Behavior |
|---|---|---|
| `GET /v1/exam-requirements` · `GET /v1/exam-requirements/:slug` | Public | Lists or reads currently verified revisions only. Reads by slug return 404 for draft and withdrawn entries. |
| `GET /v1/admin/exam-requirements?page=1` | `exams.manage` | Lists working revisions, reviewer history for the current revision and the published version number. |
| `POST /v1/admin/exam-requirements` · `PUT /v1/admin/exam-requirements/:slug` | `exams.manage` | Creates a draft from `{slug,details}` or adds a revision with `{version,details}`. |
| `POST /v1/admin/exam-requirements/:slug/verify` | `exams.verify` with enforced MFA | A different staff member sends `{version,checked_official_notice:true}` to publish the current revision. |
| `POST /v1/admin/exam-requirements/:slug/withdraw` | `exams.verify` with enforced MFA | Removes the public version immediately, preserving the editorial record. |

`details` contains `exam_name`, `organisation`, HTTPS `source_url`, nullable `notice_date`, `opens_on` and `closes_on` as YYYY-MM-DD, and `photo` and `signature` specs containing `w`, `h`, `minKB`, `maxKB` and `dpi`. See [exam requirements workflow](EXAM_REQUIREMENTS.md).

## Retention notifications

| Method & path | Guard | Behavior |
|---|---|---|
| `GET /v1/me/notifications` | Signed in | Lists saved preferences. Unset channels default to off. |
| `PUT /v1/me/notifications/:channel` | Signed in, 10/min | Channel is email, push or whatsapp. Accepts `enabled`, IANA `timezone`, nullable `quiet_start` and `quiet_end` as local minutes since midnight, and `weekly_cap` from 1–7. Email can request another confirmation after cooldown using `resend_confirmation`. |
| `GET /v1/notifications/:purpose?token=…` | Signed link | Renders a confirmation or unsubscribe form. |
| `POST /v1/notifications/:purpose?token=…` | Signed link | Applies consent confirmation or unsubscribe. |
| `POST /v1/admin/notifications/suppressions` | `notifications.manage` with enforced MFA | Suppresses an `email` address and audits the change. |

See [retention notifications](RETENTION_NOTIFICATIONS.md) for worker setup and delivery states.

## Manual publishing

| Method & path | Permission | Behavior |
|---|---|---|
| `GET /v1/admin/content/:id/ready-to-post` | `content.manage` | Returns approved text, title, hashtags, media checklist, version, platform and language. Rechecks claims and responds with `Cache-Control: no-store`. |
| `POST /v1/admin/content/:id/publications` | `content.publish`, with enforced 2FA step-up | Records an external HTTPS `post_url`, a lowercase underscore-separated `utm_campaign` and the current approved `version`. Returns 201 with the publication ID. Duplicate URLs and stale versions return 409. |
| `GET /v1/admin/content/:id/publications` | `content.manage` | Returns publication history, including earlier revisions. |

## Content calendar

All calendar routes require `content.calendar`. Super admins, marketing managers and content creators hold the permission.

| Method & path | Inputs and behavior |
|---|---|
| `GET /v1/admin/content-calendar` | `start` as `YYYY-MM-DD`, optional `days` up to 365. Returns ordered slots and live tools. |
| `GET /v1/admin/content-calendar/content` | `q` for title search. Returns up to 25 non-archived items. |
| `POST /v1/admin/content-calendar/generate` | `start`, `days` (7, 30, 90 or 365), `platform`. Returns `inserted` and `skipped` counts. Existing slots keep their values. |
| `PUT /v1/admin/content-calendar/:id` | `day`, `slot` (1–3), `topic`, `tool_slug`, nullable `content_id`, `platform`, `status` (planned or skipped), and current `version`. Returns the next version. Occupied and stale slots return 409. |

## Phase 3 endpoints

`GET /v1/admin/content` returns up to 50 rows per `page` and supports a `status` filter. The `seeded` flag identifies starter-library items in the existing response. See the [Content Studio guide](AI_MARKETING_STUDIO.md) for the seed command.
| Path | Permission | Notes |
|---|---|---|
| `POST /v1/auth/login {email, password, totp?}` | public, 10/min | Returns `mfa: true` when signed in with a code; `401 mfa_required` if 2FA is on and no code was sent |
| `POST /v1/me/mfa/setup` · `POST /v1/me/mfa/confirm {code}` | signed in | Returns the secret and an `otpauth://` URL once; then confirm with a code |
| `GET /v1/me` | signed in | Adds `session_mfa`, `mfa_enabled` |
| `GET /v1/admin/promoters/:id` · `GET /v1/admin/commissions?status=&promoter_id=` | promoters.read · commissions.read | Detail and lists for the admin UI |
| `GET /v1/admin/ai/providers` · `PUT /v1/admin/ai/providers/:id` · `PUT /v1/admin/ai/global` | ai.manage (2FA) | Spend today/month per provider, key *configured* flag only |
| `POST /v1/admin/ai/emergency-stop` | ai.use | Instant stop, no 2FA needed |
| `GET /v1/admin/content/options` · `GET/POST /v1/admin/content` · `PUT /v1/admin/content/:id` · `POST …/:id/submit` · `GET …/:id/revisions` | content.manage | |
| `POST /v1/admin/content/generate` | ai.use + content.manage, 20/min | 503 `no_ai_provider` / `ai_stopped` / `ai_unavailable`, 429 `ai_global_budget`, 502 `bad_ai_output` |
| `POST /v1/admin/content/:id/review {decision, note?}` | content.approve | Not the author (unless super admin) |
| `GET/PUT /v1/admin/settings/automation-mode` | content.manage / settings.manage (2FA) | |

## Marketing budget and expenses

- `GET /v1/admin/marketing-budget?month=YYYY-MM&page=1` requires `budget.read`. Returns planned and recorded figures in INR paise, plan source and alert status by category, and a dated history (50 records per page).
- `GET /v1/admin/marketing-budget/options` requires `expenses.manage`. Returns up to 200 recent campaign and partner choices each.
- `POST /v1/admin/marketing-expenses` requires `expenses.manage` and 2FA step-up when enabled. Takes a client UUID `id`, UTC `expense_date` (YYYY-MM-DD, today or earlier), `category`, positive integer `amount_minor`, a brief `description`, and optional `campaign_id` and `partner_id`. Returns 201 for new entries, 200 for an identical retry by the same actor or 409 when a used ID conflicts.
- `PUT /v1/admin/marketing-budget/:month/:category` requires `budget.manage` and 2FA step-up when enabled. Takes `{ planned_minor }` as a non-negative integer in paise. Applies only to the selected category and month.

Categories are `google_app_campaigns`, `micro_influencers`, `seo_content`, `meta_ads`, `print_qr_materials` and `other`. Writes audit the staff action and only store internal budgets and previously incurred costs.

## Business reports

`GET /v1/admin/reports?period=monthly&date=YYYY-MM-DD` requires `reports.read`. Supported periods are `daily`, `weekly`, `monthly`, `quarterly` and `annual`. The requested date selects its containing UTC period. The response includes inclusive `from` and `to` dates, a `partial` flag, and source-labelled values in counts or INR paise. Unavailable numeric values are null.

Add `format=pdf`, `format=xlsx` or `format=csv` for an authenticated download. Only aggregate business totals are included. See BUSINESS_REPORTS.md for optional scheduled CSV delivery.

## Partner and affiliate campaigns

- `GET /v1/promoters/me/resources` uses the session promoter. Returns only their assigned campaign links and the shared, currently approved script library. Pending, suspended and unrelated accounts have no access.
- `GET /v1/admin/campaigns/promoter-options` requires `promoters.read` and lists approved partners and affiliates.
- `PUT /v1/admin/campaigns/:id/assignment` requires `campaigns.assign` and step-up. Send `expected_promoter_id` and `promoter_id` as UUID or null. Stale changes and reassignment after attribution or expenses return 409. Campaign creation with a promoter also requires step-up.
- `GET /v1/admin/promoter-scripts` and `PUT /v1/admin/promoter-scripts/:id` require `promoter_scripts.manage` and step-up. The update takes the script `version` and `shared` boolean. Publishing to an external channel is a separate manual action.
- `GET /v1/admin/affiliate-campaign-report?from=YYYY-MM-DD&to=YYYY-MM-DD&affiliate=UUID` requires `growth.read`. The affiliate filter is optional, and dates are inclusive UTC. Amounts are in INR paise. Null means missing source data.

## Mobile association endpoints

The website serves Android Digital Asset Links at `GET /.well-known/assetlinks.json` and the iOS association at `GET /.well-known/apple-app-site-association` when its signing settings are configured. The links cover the referral and tool routes. A non-app browser request to `GET /tool/:engine` (or `GET /tool?engine=...`) redirects to a working tool, or returns 404 for an unknown engine. Resize links can include `kb` to select a matching website preset. Mobile devices reuse the device sign-in, session refresh, attribution, entitlement and tool-success API described above.

The mobile PDF tools call `POST /v1/me/tool-success` after writing the first successful output. The request contains the engine identifier only, and a pending report is retried after reconnection. The PDF UI reads `limits.features.advanced_pdf` and `limits.batch_limit` from `GET /v1/me/entitlement`.

## Official Telegram delivery

- `GET /v1/admin/content/:id/telegram` returns the configured channel username (or null), whether the mode permits delivery, and Telegram delivery history.
- `POST /v1/admin/content/:id/telegram` accepts `{ version }` for the current approved Telegram item. It starts delivery or returns the existing record. A confirmed rate limit permits a later explicitly requested retry. The returned status and post URL are the source of truth.

Both endpoints require `content.telegram` and two-factor step-up when enabled. The POST also requires Semi-automatic or Advanced mode.

## Meta publication

- `GET /v1/admin/meta/destinations` lists configured platform and account IDs. `PUT /v1/admin/meta/destinations/:platform` stores `{ account_id, access_token }`; `DELETE` disconnects it. These require `settings.manage`.
- `GET /v1/admin/content/:id/meta` returns configured destinations, allowed image origin, mode eligibility and delivery history.
- `POST /v1/admin/content/:id/meta` takes `{ version, platform, account_id, image_url, confirmed: true }`. Use `null` for Facebook or the explicitly confirmed JPEG URL for Instagram. The endpoint prepares, continues or returns the existing delivery. The two content endpoints require `content.meta`.

Both permissions require step-up when enabled. See META_PUBLISHING.md.

## YouTube uploads

- `GET|PUT|DELETE /v1/admin/youtube/destination` requires `settings.manage`. PUT accepts `{ channel_id, refresh_token }`. The secret is never returned.
- `GET /v1/admin/content/:id/youtube` returns connection status and upload history.
- `POST /v1/admin/content/:id/youtube/asset` inspects `{ asset_name }` and returns the staged file SHA-256 and size.
- `POST /v1/admin/content/:id/youtube` requires the approved `version`, `channel_id`, `asset_name`, `asset_sha256`, `visibility`, boolean `made_for_kids` and `confirmed: true`. The response records actual visibility independently from requested visibility.

Content endpoints require `content.youtube`. Both permissions require step-up when enforced. See YOUTUBE_PUBLISHING.md.

## Search performance

- `GET /v1/admin/seo/properties` lists property and source pairs with observations.
- `GET /v1/admin/seo/performance` takes `property`, `source`, `start` and `end`. Results include the requested dataset, displayed source and up to 100 query/page pairs ranked by impressions.
- `POST /v1/admin/seo/import` accepts `{ property, csv }` and requires `seo.manage` with step-up when enabled. CSV records are labelled imported. The GET routes require `seo.read`.

- `GET /v1/admin/seo/search-console` returns the configured property or null and requires `seo.read`. Credentials stay on the server.
- `POST /v1/admin/seo/search-console/sync` takes `{ start, end }` for up to 31 days. It requires `seo.manage` and step-up when enabled. The response includes the verified source, range, saved row count and excluded row count. An unconfigured server returns 503.

See SEARCH_PERFORMANCE.md for setup, the CSV contract and aggregation details.
