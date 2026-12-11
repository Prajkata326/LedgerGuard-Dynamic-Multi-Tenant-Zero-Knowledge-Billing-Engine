# LedgerGuard

LedgerGuard is a multi-tenant SaaS billing engine with isolated tenant data, authenticated APIs, idempotent charge creation, and usage analytics.

## Current implementation

- Express API with strict TypeScript settings, security headers, request limits, CORS, and basic rate limiting.
- Structured request logs include a generated request ID, response status, route, and duration; the ID is returned in `X-Request-Id` for support and tracing.
- `GET /health` is a liveness endpoint. `GET /health/ready` checks Redis and returns `503` while the API cannot use that dependency.
- RS256 JWT verification. A verified `org` claim is mapped through a server-owned organization-to-database registry; clients cannot select a database.
- Tenant database URIs can come from `TENANT_DATABASE_URIS` for local development or a JSON file mounted at `TENANT_DATABASE_URIS_FILE` by a deployment secret manager. The two sources cannot be configured at the same time.
- Separate Mongoose connection pools per configured organization.
- `POST /v1/billing/charges` validates a charge, acquires a short Redis lock for its idempotency key, and atomically stores the charge and idempotency record in a MongoDB transaction. Replays return the original charge; reusing a key for different data returns `409`.
- `POST /v1/billing/refunds` atomically records a partial or full refund against a tenant charge, enforces the remaining refundable balance, and supports idempotent retries. This creates an internal accounting record only; it does not call a payment processor or move funds.
- `GET /v1/billing/refunds` returns a paginated tenant-scoped list of refund accounting records.
- `GET /v1/billing/summary` returns charge counts and totals grouped by currency.
- `GET /v1/billing/charges` returns a tenant-scoped, newest-first charge history with bounded pagination.
- Subscription records can be created idempotently, listed with pagination/status filters, and canceled immediately through tenant-scoped endpoints. This is an internal billing record only; no payment is collected and no prorated refund is issued.
- Customer records can be created idempotently and listed with bounded pagination and name/email search. Customer identifiers are generated server-side and scoped to each tenant.
- `GET /v1/billing/analytics` summarizes internal refund totals for a selected period and active/canceled subscription records, grouped by currency and billing interval. It does not report processor payment status or collected subscription revenue.
- React billing dashboard with tenant-scoped charge volume, customer counts, recent charges, currency totals, internal refund records, subscription management, and billing analytics. Paste an RS256 access token to load live tenant data.
- Customer, refund, and subscription tables support page navigation for large tenant datasets.
- Dashboard reports can be exported as CSV with the selected period's totals, daily activity, and up to eight recent charges.

The dashboard reports only metrics backed by the current models. Refunds and subscriptions are internal accounting records; the dashboard does not initiate payment collection or processor refunds. Failed-payment analytics are not included because charges do not have processor payment statuses.

## Requirements

- Node.js 20 or later
- MongoDB replica set (transactions require replica-set support)
- Redis 6 or later
- An RS256 JWT public key and a trusted database URI for each organization

## Run locally

1. Copy `.env.example` to `.env` and configure trusted tenant database URIs. For deployment, mount the tenant registry JSON from your secret manager and set `TENANT_DATABASE_URIS_FILE`; leave `TENANT_DATABASE_URIS` unset. The mounted file must contain a JSON object mapping organization IDs to MongoDB URIs.
2. Put the JWT verification public key at the configured path (default `./keys/jwt-public.pem`). Keep the private signing key in the identity provider or secret manager; do not add keys to source control.
3. Start MongoDB as a replica set and Redis.
4. Install and run:

   ```sh
   npm install
   npm run dev
   ```

   The API listens on `http://localhost:4000` and the dashboard on `http://localhost:5173`.

The API exposes `GET /health` for liveness and `GET /health/ready` for readiness. Readiness returns `503` when Redis is unavailable. Every response includes an `X-Request-Id` header, and each request is logged as one JSON line without logging request bodies or authorization headers.

## API

Send `Authorization: Bearer <RS256 token>` with `iss=ledgerguard`, `aud=ledgerguard-api`, and an `org` claim present in the server-side tenant registry.

```http
POST /v1/billing/charges
Idempotency-Key: invoice-2026-0001
Content-Type: application/json

{"amountMinor":24000,"currency":"USD","customerId":"cus_123","description":"Pro plan"}
```

Amounts use minor currency units (for example, `24000` is USD 240.00). Each tenant database is expected to be provisioned separately. Provision tenant databases and credentials through a trusted administrative workflow, not through the public API.

To create an internal refund record, send a tenant-owned charge ID and an amount in that charge's minor currency units with a distinct idempotency key:

```http
POST /v1/billing/refunds
Idempotency-Key: refund-invoice-2026-0001
Content-Type: application/json

{"chargeId":"<tenant-charge-id>","amountMinor":5000,"reason":"Customer request"}
```

The charge balance and refund record are updated in one MongoDB transaction. A refund that exceeds the unrefunded balance returns `409`.

Create an internal subscription record with minor currency units and an explicit billing interval:

```http
POST /v1/billing/subscriptions
Idempotency-Key: subscription-cus-123-pro
Content-Type: application/json

{"customerId":"cus_123","planName":"Pro","amountMinor":2400,"currency":"USD","interval":"month"}
```

Subscription creation is tenant-scoped and idempotent. The current period is calculated in UTC; month-end dates are clamped to the last day of the target month. List records with `GET /v1/billing/subscriptions?page=1&limit=20&status=active` (`status` is optional). Cancel with `POST /v1/billing/subscriptions/{id}/cancel`; cancellation takes effect immediately on the record. No recurring collection, payment-processor integration, proration, or refund is performed.

Create a tenant customer with a name and email. Include an idempotency key; retries with the same details return the same generated customer ID:

```http
POST /v1/billing/customers
Idempotency-Key: customer-onboarding-001
Content-Type: application/json

{"name":"Ada Lovelace","email":"ada@example.com"}
```

List customers with `GET /v1/billing/customers?page=1&limit=20&q=ada`. The optional `q` searches names and email addresses within the verified tenant.

List refund records with `GET /v1/billing/refunds?page=1&limit=20` using the same bearer token. The default page size is 20 and the maximum is 50.

Load refund and subscription analytics with `GET /v1/billing/analytics?period=7d` (or `period=24h` or `period=30d`). Refund totals cover records created in the selected window; subscription commitments include all active records and are grouped by currency and billing interval.

```http
GET /v1/billing/summary?period=7d
Authorization: Bearer <RS256 token>
```

The summary accepts `period=7d` (default), `period=24h`, or `period=30d`. Results include charge and unique-customer counts, totals grouped by currency, a time series, and up to eight recent charges. The history endpoint accepts `page` (default `1`) and `limit` (default `20`, maximum `50`) and returns page counts and charge records. Both endpoints are scoped to the organization verified from the token; the client cannot choose a tenant database. Summary windows use UTC: `24h` groups records into four-hour buckets, while `7d` and `30d` use UTC calendar days. Volume is gross recorded charges and does not subtract internal refund records.

## Next milestones

1. Replace development tenant URI configuration with a managed secret-backed tenant registry and onboarding workflow.
2. Add webhook/outbox delivery and payment-processor refund execution with reconciliation.
3. Add explicit payment statuses and billing-model breakdowns to analytics.
4. Add observability, operational migrations, deployment configuration, and integration/load validation.
