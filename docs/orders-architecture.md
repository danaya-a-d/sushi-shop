# Orders: architecture decisions

Approved design for server-side orders, guest access and checkout options. Implementation goes in stages; this file
records the decisions so that later stages follow them. Status per stage is at the end.

## Endpoints

All paths are served under `/api` on Vercel (`API_PREFIX`); locally the API serves them without a prefix.

| Method and path | Purpose | Responses |
| --- | --- | --- |
| `GET /checkout/options` | delivery fees, payment methods, currency, order total limit | 200 |
| `POST /guest-session` | ensure a guest session: create one or confirm the current one, set the cookie | 204 |
| `POST /orders` | create an order (guest session cookie and `Idempotency-Key` required) | 201, 400, 401, 403, 409, 413, 415, 422, 429, 503 |
| `GET /orders/:id` | read an order owned by the current viewer | 200, 404 |

## Error format

Every error response from the API has one shape:

```json
{ "statusCode": 409, "code": "CART_CHANGED", "message": "…", "errors": [], "details": {} }
```

`errors` (field errors, `{ path, message }`) and `details` (machine-readable context, e.g. unavailable products) are
optional. 5xx responses never contain internal details; the cause is logged on the server without request bodies or
personal data.

**Logging database errors.** Prisma and PostgreSQL error texts can contain request values: PostgreSQL puts the whole
row into `detail` on a CHECK violation ("Failing row contains (…, name, phone, …)"), and Prisma prints query arguments
on validation errors. For such errors the log keeps only the error class, the Prisma code, the SQLSTATE, the model,
the constraint name and the stack frames (`apps/api/src/common/error-log.ts`). Errors raised by our own code are
logged in full.

## `POST /orders` contract

```
POST /api/orders
Cookie: sushi_guest=<token>          required
Idempotency-Key: <UUID>              required
Content-Type: application/json
```

```json
{
  "customer": { "name": "Айгерим Сапарова", "phone": "+7 701 123-45-67" },
  "delivery": {
    "method": "courier",
    "address": { "street": "Абая", "house": "10", "apartment": "5", "floor": null, "intercom": null }
  },
  "paymentMethod": "card_on_delivery",
  "comment": "Без васаби",
  "items": [{ "productId": "3", "quantity": 2 }],
  "expectedTotalMinorUnits": 970000
}
```

- Objects are strict: unknown fields (prices, totals, statuses) are rejected with 400.
- `delivery.method` is `pickup` (no `address` allowed) or `courier` (`street` and `house` required).
- Strings are trimmed. Empty optional strings mean `null`. Lengths are limited to the database columns. Control
  characters are rejected; only `comment` may contain line breaks.
- `items`: 1–50 positions, unique `productId`, `quantity` an integer from 1 to 99.
- The phone number is stored as entered (after trimming). Normalization is decided together with accounts.

Response `201`, `Cache-Control: no-store`, `Set-Cookie` with the session cookie:

```json
{
  "id": "0193…", "number": 42, "status": "new", "paymentStatus": "unpaid",
  "createdAt": "2026-11-27T10:00:00.000Z", "currency": "KZT",
  "customer": { "name": "…", "phone": "…" },
  "delivery": { "method": "courier", "address": { "street": "…", "house": "…", "apartment": null, "floor": null, "intercom": null } },
  "paymentMethod": "card_on_delivery", "comment": "…",
  "items": [{ "productId": "3", "name": "…", "weightGrams": 250, "unitPriceMinorUnits": 450000, "quantity": 2, "lineTotalMinorUnits": 900000 }],
  "subtotalMinorUnits": 900000, "deliveryFeeMinorUnits": 70000, "totalMinorUnits": 970000
}
```

A replay returns the same order (its current state) with `Idempotent-Replayed: true`. Both the first response and
the replay carry `Location: /api/orders/{id}`, pointing at the same resource. `productId` becomes `null` if the
product is later deleted; the item snapshot stays.

| Status | `code` | When |
| --- | --- | --- |
| 400 | `IDEMPOTENCY_KEY_REQUIRED`, `INVALID_IDEMPOTENCY_KEY` | header missing or not a UUID |
| 400 | `VALIDATION_FAILED` | body does not match the contract; `errors` lists one error per field path, without values |
| 401 | `GUEST_SESSION_REQUIRED` | cookie missing, malformed, unknown or expired (not distinguished); call `POST /guest-session` and retry with the same key |
| 403, 413, 415 | `FORBIDDEN_ORIGIN`, `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE` | request guards, before the body is read |
| 409 | `PRODUCTS_UNAVAILABLE` | a product is missing or inactive; `details.productIds` (ids from the request only) |
| 409 | `CART_CHANGED` | the server total differs from `expectedTotalMinorUnits`; `details.totalMinorUnits` |
| 422 | `ORDER_TOTAL_LIMIT_EXCEEDED` | total above the limit from `/checkout/options`; `details.maxTotalMinorUnits` |
| 422 | `IDEMPOTENCY_KEY_REUSED` | the key belongs to a different request or owner |
| 429 | `ORDER_RATE_LIMITED` | more than 5 orders of the session in 10 minutes; `Retry-After` |
| 503 | `SERVICE_UNAVAILABLE` | temporary database failure, nothing was created; `Retry-After: 1`, retry with the same key |

**Processing order.** Checks that need no database come first: the cookie format (401), the key (400), the body
(400). Then a single transaction (READ COMMITTED) runs:

1. lock the guest session row (`SELECT … FOR UPDATE`); missing or expired → 401;
2. look up the order by key: replay, or 422;
3. per-session limit;
4. read the products (no locks: the price is fixed at the moment it is read);
5. compute the total; then check the limit and `expectedTotalMinorUnits`;
6. create the order with item snapshots: `status = NEW`, `paymentStatus = UNPAID`, `createdAt` from the application
   clock (the same clock as the session expiry and the limit window);
7. extend the session to 7 days from now.

**Time limits.** No request waits indefinitely:
- waiting for the session lock: `lock_timeout` 3 s, so one session's requests queue for at most this long;
- one statement: `statement_timeout` 5 s;
- waiting for a connection to start the transaction: 5 s;
- the whole transaction: 10 s.

On a timeout, a deadlock or a lost connection the transaction is rolled back and the client gets 503. Retrying with
the same key is safe:
- if the order was not created, it is created;
- if it was committed but the response was lost, the retry returns it.

The server does not retry by itself.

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
- Access check in one place: `ownedBy(viewer)` in `apps/api/src/orders/order-access.ts` returns the owner condition
  that goes into the Prisma query itself (`WHERE id = … AND guestSessionId = …`), so another owner's order is never
  loaded. It never returns an empty filter: in Prisma `{ guestSessionId: undefined }` means "no condition", so a missing
  owner throws (500) instead of querying all orders. The same function will serve the future order history list.
- Anything else than the owner gets the same 404, so the existence of an order is not revealed. Knowing an order id
  is never enough.
- Future accounts: `viewer` gains `userId`, and `ownedBy` returns "guest session OR user". `Order.userId` is added
  together with the `User` model. A missing guest cookie is then not an error for a signed-in user, which is why it
  already yields 404, not 401. ADMIN access goes through separate `/admin/*` endpoints with a role check, not through
  `ownedBy`.

### `GET /orders/:id`

- 200 with the same body as `POST /orders` (`toOrderResponse`).
- 404 `NOT_FOUND` with one identical body and headers when:
  - the order does not exist or belongs to someone else;
  - the id is not a UUID (it never reaches the database);
  - the cookie is missing, malformed or unknown;
  - the owning session has expired. The order stays in the database; it is just no longer available with that
    cookie.
- `Cache-Control: no-store` on every response of this route: 200, every 404 and 5xx. It is set before any check; the
  exception filter keeps response headers.
- Reading does not set a cookie and does not extend the session.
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
| Concurrent requests with one key | serialized by the session lock (see below). Across sessions, the unique index is the final guard: only a `P2002` on `Order_idempotencyKey_key` leads to re-reading the stored order; other unique violations are not treated as replays |
| Failed attempt (4xx, 5xx, timeout) | rolled back, nothing is reserved; the same key can be retried |

On a replay the session expiry is not extended, but the cookie is set again with the session's remaining lifetime, in
case the browser never received the cookie from the lost first response.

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
| 3 | `POST /orders`: validation, pricing, transaction, idempotency, per-session limit | implemented locally; Preview checks pending |
| 4 | `GET /orders/:id`, access check | implemented locally; Preview checks pending |
| 5 | Infrastructure with the owner: Neon branch for Preview, Neon migration, WAF rule, Preview checks | — |
| 6a | Frontend: delivery fees from the API, dev rewrite | — |
| 6b | Frontend: order submission, retries, order result page | — |
| 7 | Documentation | — |
