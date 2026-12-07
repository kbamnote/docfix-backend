# Official Telegram publishing

Open a Telegram item in **Admin → Content Studio**, approve the exact version, open **Telegram publishing**, and confirm the action. The channel is configured on the server. The integration sends the approved title, text and hashtags as plain text and disables previews. The manual ready-to-post and publication history tools remain available in Content Studio.

## Configuration

Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHANNEL` on the API server. Use the public channel username and give the bot permission to post there. The server never returns the bot token; provider errors are reduced to outcome codes. The bot token is an environment secret. Telegram Bot API tokens are not OAuth tokens. The demo leaves the integration unconfigured.

A staff member needs `content.telegram` and, when enabled, two-factor step-up. Delivery also needs the Semi-automatic or Advanced automation mode. A staff confirmation authorises one attempt. The server rechecks claims, destination platform, automation mode and the exact approved version before the call. Mock AI content stays ineligible. Content and settings are locked during the bounded delivery request so the verified version cannot change before delivery.

## Delivery history

A durable record reserves one content version per channel before contacting Telegram. Repeating the request returns the existing record. A Telegram response that explicitly reports rate limiting enables a staff-triggered retry after the provider delay, up to three attempts. A rejected request, timeout, unclear receipt, or interrupted delivery needs operator review. Confirm the channel result and use the manual publication history to record a verified URL when needed. An uncertain attempt cannot be replayed by the integration.

The Content Studio panel lists each delivery's latest state, attempts, retry time and confirmed Telegram URL. The append-only audit log retains individual attempt events. Migration 015 adds the Telegram delivery table. Roll back only after preserving the delivery records and disabling Telegram publishing to retain duplicate protection and history.

This is the Telegram portion of Stage D1. Live delivery awaits a configured bot and an authorised publishing channel. Meta, YouTube and the later integrations remain pending. [Telegram Bot API](https://core.telegram.org/bots/api#sendmessage)
