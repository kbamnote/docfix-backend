# DocFix AI backend

This repository contains the Fastify API, PostgreSQL migrations, staff access controls, partner and payment workflows, and marketing integrations. The [DocFix website](https://github.com/kbamnote/docfix-frontend) is deployed separately.

## Local development

1. Use Node.js 22.16 or newer and PostgreSQL 15 or newer. Run `npm ci`.
2. Copy `.env.example` to `.env`. Set `DATABASE_URL` for a development database and `JWT_SECRET` to a unique random value of at least 32 characters. Set `SITE_URL` and `WEB_ORIGINS` to `http://127.0.0.1:3000` for the default frontend.
3. Run `npm run migrate`, then `npm run create-admin -- owner@example.com` to create the first staff account. Save the one-time password from the terminal and change it after sign-in.
4. Run `npm run dev`. Check [API health](http://127.0.0.1:4000/health) and sign in through the frontend's `/admin` page.

Use a stable `MFA_ENC_KEY` to enrol staff in two-factor sign-in. See [the example environment](.env.example) for provider settings and keep real credentials in your environment or hosting secret manager.

## Checks and deployment

Run `npm run typecheck` and `npm test`. Set `TEST_PG_URL` to a disposable PostgreSQL environment where the test role can create and drop temporary databases. Set `TEST_REDIS_URL` to a disposable Redis instance for the shared rate-limit tests.

Deploy from the repository root with `npm ci --omit=dev` and `npm start`. Set `NODE_ENV=production`, use a PostgreSQL database and HTTPS, and set `WEB_ORIGINS` to the deployed frontend origin. Back up the database and apply migrations as a separate release step. See [Database migrations](DATABASE_MIGRATIONS.md) and the [recovery runbook](docs/RUNBOOK.md).

See the [API contract](API.md) and [Search Console setup](SEARCH_PERFORMANCE.md). Copy tool catalogue changes from the frontend's `contracts/productFacts.json` into `src/domain/productFacts.json` so content and claim checks use the current registry.
