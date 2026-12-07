# Search performance

Open **Admin → Search performance** to import dated Google Search Console data and review search query and page performance by property, source and date range. Use a Search Console URL-prefix property ending in a slash or a domain property such as `sc-domain:example.com`.

The CSV takes one row per date, query and absolute page URL. Use the header `Date,Query,Page,Clicks,Impressions,Position` and ISO dates. Each row needs a property-owned URL with no parameters or fragment. Import up to 2,000 rows and 220 KB per file. This format requires combined date, query and page dimensions. If the source provides separate tables for each dimension, obtain a combined export first. [Google Search Console Search Analytics dimensions](https://developers.google.com/webmaster-tools/v1/searchanalytics/query)

Imports require the `seo.manage` permission and step-up when enabled. Re-importing a date, query and page updates that observation within the same property and source. Malformed rows or duplicate keys in a single CSV reject the whole import. Audit records save the property, source and row count.

The report shows the 100 query and page pairs with the most impressions in the selected range. It adds clicks and impressions, derives CTR from those totals, and weights average position by impressions. Missing observations show as unavailable. The report contains rows actually provided by the source, so treat it as a query and page breakdown rather than property-wide totals.

## Direct Google import

Enable the Search Console API for a Google Cloud OAuth client. Obtain an offline refresh token from an account with access to the configured property. Request `https://www.googleapis.com/auth/webmasters.readonly` when authorising the client. Set `GSC_PROPERTY`, `GSC_OAUTH_CLIENT_ID`, `GSC_OAUTH_CLIENT_SECRET` and `GSC_OAUTH_REFRESH_TOKEN` on the API server and restart it. [Google OAuth setup](https://developers.google.com/identity/protocols/oauth2/web-server)

Open **Admin → Search performance → Google Search Console** and select up to 31 days in Pacific time. The import confirms property access and reads final Web search data grouped by date, query and page. Google returns a limited set of top rows. If a request returns more than 10,000 rows, shorten the date range. The import saves eligible rows only after all pages succeed, and reports excluded rows. Re-importing updates matching observations within the verified dataset. An empty response keeps any previously recorded observations. [Search Analytics API](https://developers.google.com/webmaster-tools/v1/searchanalytics/query)

Google rows are labelled **verified**. CSV rows remain **imported** even when both sources cover the same property, query, page and date. Live Google verification requires authorised credentials. Keyword mapping, opportunity detection and SEO metadata approval and rollback remain in Phase 3.

Migration 018 adds `search_performance`. Export any required observations before rolling back the migration.
