# Orders: architecture decisions

Approved design for server-side orders, guest access and checkout options. Implementation goes in stages; this file
records the decisions so that later stages follow them. Status per stage is at the end.

## Endpoints

All paths are served under `/api` on Vercel (`API_PREFIX`); locally the API serves them without a prefix.

| Method and path | Purpose | Responses |
| --- | --- | --- |
| `GET /checkout/options` | delivery fees, payment methods, currency, order total limit | 200 |
| `POST /guest-session` | ensure a guest session: create one or confirm the current one, set the cookie | 204 |
| `POST /orders` | create an order (guest session cookie and `Idempotency-Key` required) | 201, 400, 401, 403, 409, 413, 415, 422, 429 |
| `GET /orders/:id` | read an order owned by the current viewer | 200, 404 |

## Error format

Every error response from the API has one shape:

```json
{ "statusCode": 409, "code": "CART_CHANGED", "message": "…", "errors": [], "details": {} }
```

`errors` (field errors, `{ path, message }`) and `details` (machine-readable context, e.g. unavailable products) are
optional. 5xx responses never contain internal details; the cause is logged on the server without request bodies or
personal data.

**Not every error comes from our API.** A 429 from Vercel WAF, a Vercel platform error or a network failure has a
different body (or none). The frontend must classify responses by HTTP status first and treat our body format as
optional.

## Delivery fees: single source of truth

- Fees, payment methods, currency and the order total limit live in `apps/api/src/checkout/checkout-options.ts`.
- `GET /checkout/options` exposes them; order creation computes the delivery fee with the same module.
- The frontend has no fee constants of its own (the current 700 ₸ in `apps/web/lib/checkout-schema.ts` is removed in
  the frontend stage). If the options cannot be loaded, checkout shows an error with retry and does not substitute a
  fallback fee.
- If a fee changes while a customer is on the page, `expectedTotalMinorUnits` makes order creation return 409.

## Guest sessions and access to orders

- Cookie `sushi_guest`: 32 random bytes (base64url), `HttpOnly`, `Secure` (configurable off for http://localhost),
  `SameSite=Lax`, `Path=/api`. The database stores only the SHA-256 of the token.
- The session is created by an explicit `POST /guest-session` before `POST /orders`, so that a lost order response
  never loses the cookie that proves ownership.
- Lifetime: 7 days after the last order (each successful order extends it). An expired or lost cookie means the guest
  can no longer see the order on the site; the order stays in the database.
- `POST /guest-session` with a valid, unexpired cookie keeps the session (no new row, the expiry is not extended);
  a missing, malformed, unknown or expired cookie gets a new session. `Cache-Control: no-store`.
- `Secure` is on unless `GUEST_COOKIE_SECURE=false` (local development over http only).
- **Expiry does not delete the row.** An expired session is simply no longer accepted. A session that owns orders
  cannot be deleted (`onDelete: Restrict`). The cleanup and retention policy is decided separately, together with
  orders and accounts.
- Access check in one place: `canReadOrder(order, viewer)`. Anything else than the owner gets 404, so the existence of
  an order is not revealed. Knowing an order id is never enough.
- Future accounts: `viewer` gains `userId` and `role`; `Order.userId` is added together with the `User` model.
  ADMIN access goes through separate `/admin/*` endpoints.
- **Linking guest orders to an account is not automatic.** A shared guest cookie alone is not enough to assign orders
  to an account: the future flow must show the orders and require an explicit, verified confirmation from the user.
  Nothing is implemented for this now.

## CSRF protection for state-changing requests

`SameSite=Lax` is one layer, not the only one. State-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`) also pass a
server-side origin check:

- if the `Origin` header is present, it must be in an explicit allowlist: `WEB_ORIGINS` plus the current Vercel
  deployment's addresses from platform system variables (`VERCEL_URL`, `VERCEL_BRANCH_URL`,
  `VERCEL_PROJECT_PRODUCTION_URL`, as `https://…`); `Origin: null` is rejected;
- `Sec-Fetch-Site: cross-site` is rejected;
- requests without `Origin` (non-browser clients) are allowed; they carry no victim's cookies.
- A request with a body must be `application/json` (415 otherwise), so a cross-site HTML form cannot produce a valid
  request. Requests without a body (`POST /guest-session`) pass.

The request's own origin is **not** derived from `Host` or `X-Forwarded-*`: request headers are not proof of the
site's address. A legitimate domain missing from the list gets a 403 instead of granting extra access; additional
domains (a custom domain, other production aliases) are added to `WEB_ORIGINS`. Whether the system variables reach
the API service on Vercel Services must be verified on a Preview deployment.

Both checks run before the body is parsed. Rejected requests get 403 `FORBIDDEN_ORIGIN` or 415
`UNSUPPORTED_MEDIA_TYPE`.

## Idempotency

- `Idempotency-Key` (UUID) is required for `POST /orders`. The client creates a new key for every new intent and reuses
  it for retries of the same content.
- `Order.idempotencyKey` is globally unique; `Order.requestFingerprint` is the SHA-256 of the canonical, validated
  request (fixed field order, trimmed strings, items sorted by `productId`, `expectedTotalMinorUnits` included).
- Only successful orders reserve a key; 4xx responses store nothing.

| Situation | Result |
| --- | --- |
| New key | order is created, 201 |
| Same key, same fingerprint, same owner | the stored order is returned, 201 with `Idempotent-Replayed: true` |
| Same key with a different fingerprint or owner | 422 `IDEMPOTENCY_KEY_REUSED`, no data disclosed |
| Concurrent requests with one key | serialized (see below); the unique index is the final guard, `P2002` leads to re-reading the stored order |

Lost responses: before sending, the frontend keeps `{ key, body }` in `sessionStorage` and resends it after a network
error or a reload; the server answers with the same order. `sessionStorage` is only a retry buffer, never the source of
order data.

## Rate limiting

Two layers, no Redis:

1. **Vercel WAF** (Hobby plan: one rate limit rule per project, fixed window 10 s – 10 min, keyed by IP, counters per
   region): `POST` to `/api/orders` or `/api/guest-session`, about 20 requests per 60 s per IP, action 429.
   WAF 429 responses do not use our error format (see above).
2. **Per guest session in the database: strict, not approximate.** Order creation runs in a transaction that first
   locks the guest session row (`SELECT … FOR UPDATE`). Within that lock it checks the idempotency key, then counts the
   session's orders in the last 10 minutes and rejects with 429 above 5. Requests of one session are serialized, so
   concurrent requests cannot exceed the limit. An idempotent replay of an existing order is answered before the limit
   check and is never counted or blocked as a new order.

The per-session limit does not stop an attacker who creates many sessions; that is what the WAF rule covers.

**Preview deployments.** Vercel documentation does not state whether WAF custom and rate limit rules apply to Preview
deployments or how they interact with Deployment Protection. This must be verified on a real Preview deployment, not
assumed; until then the WAF rule is only considered verified for Production.

## Databases and environments

- Integration tests and migration checks use the isolated local `*_test` database.
- **Preview deployments use an isolated Neon database (branch) from the first Preview deployment that can write
  data** (guest sessions or orders). Pushing a branch triggers a Preview deployment automatically, so the isolated
  Preview `DATABASE_URL` must be configured before such a branch is pushed. Preview orders never reach the production
  database.
- Migrations are applied to Neon only by the project owner, before deploying code that depends on them. Migrations
  are additive, so old code keeps working with the new schema.

### Migration status

| Migration | Local / test | Neon Preview | Neon Production |
| --- | --- | --- | --- |
| `20261124000000_orders_guest_sessions` | applied | applied | **not applied**: must be applied by the owner before the branch is merged into `main` |

## Order and payment status

`POST /orders` always sets `status = NEW` and `paymentStatus = UNPAID`; clients cannot set statuses. Status transition
rules (admin stage) and a `Payment` table for online payments confirmed by provider webhooks (payment stage) are added
later.

## Stages

| # | Stage | Status |
| --- | --- | --- |
| 1 | API foundation: unified error format, request body limit, `GET /checkout/options` | done |
| 2 | Migration, guest session, origin check | done (Preview verified) |
| 3 | `POST /orders`: validation, pricing, transaction, idempotency, per-session limit | — |
| 4 | `GET /orders/:id`, access check | — |
| 5 | Infrastructure with the owner: Neon branch for Preview, Neon migration, WAF rule, Preview checks | — |
| 6a | Frontend: delivery fees from the API, dev rewrite | — |
| 6b | Frontend: order submission, retries, order result page | — |
| 7 | Documentation | — |
