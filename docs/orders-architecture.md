# Orders: architecture decisions

Approved design for server-side orders, guest access and checkout options. Implementation goes in stages; this file
records the decisions so that later stages follow them. Status per stage is at the end.

## Endpoints

All paths are served under `/api` (`API_PREFIX=/api`), on Vercel and locally. Locally the browser reaches them through
the Next.js rewrite of `/api/*` to `API_URL`, which keeps the path, so cookies and `Location` match Vercel.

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
- one lock acquisition attempt: `lock_timeout` 3 s;
- one statement, including all its lock waits: `statement_timeout` 5 s;
- waiting for a connection to start the transaction: 5 s;
- the whole transaction: 10 s.

**What bounds the wait in the session queue.** Postgres applies `lock_timeout` to each lock acquisition attempt
separately. With several requests of one session queued on the same row, a waiter usually starts a new attempt each
time the lock changes hands, so its `lock_timeout` restarts. The total wait is therefore bounded by
`statement_timeout` (SQLSTATE `57014`), not by `lock_timeout` (`55P03`). `lock_timeout` fires only when one holder
keeps the lock for more than 3 s.
- Checked locally: with holders keeping the lock for 2 s, a waiter that advanced through the queue waited 4.1 s
  without an error, while a waiter stuck behind one lock got `55P03` after 3 s.
- Both errors give 503 with `Retry-After: 1`, and the transaction is rolled back.
- With the functions next to the database (see "Function region"), a full create transaction takes tens of
  milliseconds, so 10 parallel requests of one session finish well within the limits. The queue itself is not
  optimized: serializing one session's requests is intended, and the timeouts are not raised.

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
domains (a custom domain, other production aliases) are added to `WEB_ORIGINS`. The system variables reach the API
service on Vercel Services: verified on Preview and on Production (2026-12-01: `POST /api/guest-session` from
`sushi-shop-jet.vercel.app` 204, with a foreign `Origin` 403). `WEB_ORIGINS` is not set on Vercel. The alias
`sushi-shop-danaya-a-ds-projects.vercel.app` is not in the list and gets 403 on mutations; it is behind Vercel
Authentication and not used by customers.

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
order data. The client side is described in "Frontend: order submission and result page (stage 6b)".

## Rate limiting

Two layers, no Redis:

1. **Vercel WAF**: `POST` to exactly `/api/orders` or `/api/guest-session`, 40 requests per 10 minutes per IP,
   action 429. Active on Production and Preview since 2026-12-01. The exact rule, the reasoning and the test results
   are in "Platform protection: Vercel WAF" below. WAF 429 responses do not use our error format and carry no
   `Retry-After` (see there).
2. **Per guest session in the database: strict, not approximate.** Order creation runs in a transaction that first
   locks the guest session row (`SELECT … FOR UPDATE`). Within that lock it checks the idempotency key, then counts the
   session's orders in the last 10 minutes and rejects with 429 above 5. Requests of one session are serialized, so
   concurrent requests cannot exceed the limit. An idempotent replay of an existing order is answered before the limit
   check and is never counted or blocked as a new order.

The per-session limit does not stop an attacker who creates many sessions; that is what the WAF rule covers.

**Preview deployments.** Vercel documentation does not state whether WAF custom and rate limit rules apply to Preview
deployments or how they interact with Deployment Protection, so this was tested on a real Preview deployment: the rule
counts and limits Preview traffic (see "Preview tests" below). Production was tested the same way at the rollout
(see "Production tests").

## Platform protection: Vercel WAF

### Hobby plan limits

From the Vercel documentation (rate limiting, custom rules and WAF pages, updated August–September 2026):

| Item | Hobby |
| --- | --- |
| Rate limit rules | 1 per project, counted within at most 3 custom rules |
| Window | 10 s – 10 min, fixed window only |
| Keys | IP or JA4 (headers are Enterprise only) |
| Included | 1,000,000 allowed requests |
| Follow-up actions | 429 (default), Log, Deny (403), Challenge |
| Counters | per region: traffic from several regions can exceed the configured limit |
| Changes | take effect globally within about 300 ms, no redeploy; rollback through the Audit Log ("Restore") |

The rate limit rule cannot be defined in `vercel.json` (it supports only `deny` and `challenge`). It lives in the
project firewall settings, so this section is its source of truth: any change is made here first.

### The rule

The active rule (`rule_rate_limit_order_and_guest_session_creation_ZzU8ut`): published for Preview with the Vercel CLI on
2026-11-27, extended to Production on 2026-12-01 (Log first, then 429; firewall configuration version 4):

```json
{
  "name": "Rate limit order and guest session creation",
  "description": "Production and Preview, 429: POST /api/orders and POST /api/guest-session (exact paths), 40 requests per 600 s per IP",
  "active": true,
  "conditionGroup": [
    {
      "conditions": [
        { "type": "method", "op": "eq", "value": "POST" },
        {
          "type": "path",
          "op": "inc",
          "value": ["/api/orders", "/api/orders/", "/api/guest-session", "/api/guest-session/"]
        }
      ]
    }
  ],
  "action": {
    "mitigate": {
      "action": "rate_limit",
      "rateLimit": { "algo": "fixed_window", "window": 600, "limit": 40, "keys": ["ip"], "action": "rate_limit" },
      "redirect": null,
      "actionDuration": null
    }
  }
}
```

- **One group, AND.** `POST AND the path is one of the set`. A `GET` never matches, and neither does any
  other path: the catalog, `/checkout/options` and `GET /orders/:id` stay outside the limit. Both paths share one
  counter per IP.
- **Exact set of paths (`inc`), not a prefix (`pre`).** The limit is meant for order and session creation only.
  - A prefix would also catch future order mutations (`POST /api/orders/:id/cancel`, a payment start) and any path
    that merely starts with the same characters (`/api/orders-export`, `/api/guest-sessions`).
  - New mutation routes get their own limits when they are added.
  - The set includes the trailing-slash variants because Express accepts them.
- **Path variants.** Express routes case-insensitively and accepts a trailing slash by default. Checked locally:
  - `/api/Orders`, `/API/orders`, `/api/ORDERS` and `/api/orders/` all reach the order handler;
  - `/api//orders`, `/api/%6Frders` and `/api/orders;x` get 404.

  The WAF documentation states that "All operators are case insensitive". The Preview tests confirm it: `/api/Orders`
  and `/api/orders/` were counted and limited. Firewall Traffic records the path as sent, without normalization.
  Express routing is not changed.
- **No environment condition: Production and Preview.** The WAF configuration is project-wide, and Hobby allows one
  rate limit rule, so one rule covers both environments and every host of the project (the production domain, its
  aliases, Preview and deployment URLs).
  - Until the merge the rule had an `environment = preview` condition, because Production had no such routes yet.
  - The counter appears to be shared by one IP across hosts: a test series on Production also limits that IP on
    Preview until the window ends.
  - The only `POST` routes of the API are these two; every other route is `GET`, and the web app has no server
    actions. A new mutation route needs its own decision about the limit.
- **Deployment Protection runs before the custom WAF rules.** Requests stopped by it never reach the rule; tests on
  protected Preview deployments use a share link.
- **Limit: 40 per 10 minutes.**
  - One checkout takes 2–4 requests: the session, the order, a possible retry after `CART_CHANGED`.
  - Five orders in a row (the per-session limit) fit in about 20 requests, which leaves room for users behind a
    shared IP (mobile carriers, offices).
  - The long-run ceiling is 40 requests per IP per 10 minutes. A fixed window allows a burst of up to 80 around a
    window boundary; Hobby has no other algorithm.
- **Key: IP, not JA4.** JA4 fingerprints the TLS client and is the same for everyone using the same browser build,
  so it would turn the limit into a shared one.
- **Action: 429**, not Challenge (made for pages; it breaks `fetch`) and not Deny (403 is indistinguishable from
  `FORBIDDEN_ORIGIN`). The rule went through Log first, then was switched to `rate_limit`.
- **The WAF 429 response** (recorded on Preview):
  - headers: `content-type: application/json`, `cache-control: private, no-store, max-age=0`,
    `x-vercel-mitigated: deny`, `server: Vercel`;
  - there is **no `Retry-After`** header;
  - body: `{"error":{"code":"429","message":"Too Many Requests","id":"fra1::…"}}`, which is not our error format.

  So the frontend recognizes the WAF 429 by its status, not its body, and waits on its own before retrying when the
  header is absent. Our own 429 (`ORDER_RATE_LIMITED`) has our body and `Retry-After`.
- **Mutations come from the browser only.** Server-side requests from Next.js arrive from Vercel's addresses, so
  routing `POST /api/orders` or `/api/guest-session` through the Next.js server would put all customers under one
  counter. The frontend calls these endpoints from the browser.
- **Relation to the per-session limit.** The layers complement each other:
  - WAF runs before the function and limits mass session creation per IP;
  - the database limit stays exact and independent of regions;
  - a retry with the same `Idempotency-Key` after a WAF 429 is safe.

### Managing the rule

- The rule is managed with the Vercel CLI (`vercel firewall rules …`). The Vercel MCP connection can read the
  firewall configuration but is not allowed to change it (403).
- Changes are staged as drafts and checked with `rules inspect` and `diff`. `publish` shows a preview and goes live
  only with `--confirm-name` and the preview's `--effects-digest`.
- Changing the follow-up action with `rules update` needs the full rate limit options (`--action rate_limit`,
  algorithm, window, requests, keys) repeated with their current values. With `--rate-limit-action` alone the CLI
  reports "No changes detected". Conditions are kept as long as `--condition` is not passed.
- **Rollback:** `vercel firewall rules disable "<rule>"` followed by `publish`, or restoring the previous version
  through the Firewall Audit Log. It takes effect within seconds.
- After a test the tester's IP stays limited on these two paths until the window ends (up to 10 minutes).

### Preview tests (2026-11-27)

Test requests match the rule but write nothing:
- `POST /api/orders` without the guest cookie gets 401 before the transaction;
- `POST /api/guest-session` with a foreign `Origin` gets 403 and creates no session.

None of the responses set the guest cookie, and no orders or sessions were created. The traffic was checked with
`vercel firewall traffic list` and `traffic inspect rule <id>`.

1. **Log** (version 1, 58 requests from one IP, deployment in `fra1`):
   - 37 × `/api/orders`, then `/api/Orders`, `/api/ORDERS` and `/api/orders/`: 401;
   - 3 × `/api/guest-session` with a foreign `Origin`: 403;
   - 3 more × `/api/orders`: 401, nothing was blocked;
   - the controls (`GET /api/products`, `GET /api/orders/:id`, `POST /api/orders/:id`, `POST /api/orders-export`)
     answered normally.

   Firewall Traffic: 52 `allow` and **6 `log`**, all 6 from the rule, all on the Preview host. In Log mode only the
   requests over the limit are recorded for the rule; requests within the limit appear as `allow`.
   - 6 = 46 − 40 means all 46 matching requests were counted, including the path variants and the session
     requests.
   - The controls were not counted: otherwise there would be more than 6.
   - The per-path breakdown inside the rule is approximate (it changed between queries at the same total), so only
     the totals are relied on.
2. **429** (version 2, a fresh window 14 minutes after the Log test, 53 requests):
   - 37 × `/api/orders`: 401, and 3 × `/api/guest-session`: 403. All 40 reached the API.
   - Then 2 × `/api/orders`, 1 × `/api/guest-session`, `/api/Orders` and `/api/orders/` got **429 from the WAF**.
     The counter is shared, and the path variants are limited.
   - After the limit: `GET /api/products` and `GET /api/checkout/options` 200, `GET /api/orders/:id` 404,
     `POST /api/orders/:id` 404, `POST /api/orders-export` 404. These are the API's answers, not the WAF's.
   - Production (`sushi-shop-jet.vercel.app`) from the same IP after the limit: `GET /api/products` 200, and
     `POST /api/orders` 404 from the current Production code, not 429.

   Firewall Traffic: 48 `allow` and **5 `rate-limit`**, all 5 from the rule, on the Preview host. The 2 Production
   requests are `allow`.

### Production tests (2026-12-01)

The same no-write series on `sushi-shop-jet.vercel.app`, after the `environment` condition was removed. No orders or
sessions were created (checked in the database afterwards).

1. **Log** (version 3, 17:48 UTC, 46 matching requests from one IP):
   - 40 × `/api/orders` plus `/api/Orders`, `/api/ORDERS` and `/api/orders/`: 401;
   - 3 × `/api/guest-session` with a foreign `Origin`: 403;
   - nothing was blocked; the controls (`GET /api/products`, `/api/checkout/options`, `/`, `GET /api/orders/:id`,
     `POST /api/orders/:id`, `POST /api/orders-export`) answered normally.

   Firewall Traffic: **6 `log`** (46 − 40), all from the rule, on the production host.
2. **429** (version 4, a fresh window at 18:00 UTC):
   - 37 × `/api/orders`: 401, and 3 × `/api/guest-session`: 403. All 40 reached the API.
   - Then 2 × `/api/orders`, 1 × `/api/guest-session`, `/api/Orders` and `/api/orders/` got **429 from the WAF**, with
     the same response as on Preview (`x-vercel-mitigated: deny`, no `Retry-After`).
   - After the limit the controls answered normally (200 or the API's 404), and so did the pages.

   Firewall Traffic: **6 `rate-limit`** (the 5 above and one more header check), all from the rule, on the production
   host. 12 `deny` from the platform DDoS Mitigation earlier the same day came from a single unrelated address and
   are not related to the rule.

## Databases and environments

- Integration tests and migration checks use the isolated local `*_test` database.
- **Preview deployments use an isolated Neon database (branch) from the first Preview deployment that can write
  data** (guest sessions or orders). Pushing a branch triggers a Preview deployment automatically, so the isolated
  Preview `DATABASE_URL` must be configured before such a branch is pushed. Preview orders never reach the production
  database.
- Migrations are applied to Neon only by the project owner, before deploying code that depends on them. Migrations
  are additive, so old code keeps working with the new schema.

### Connection strings

| Use | Host | Why |
| --- | --- | --- |
| Application (Vercel, Production and Preview) | Neon **pooled** host (`…-pooler…`) | Fluid Compute can run several instances, each with its own `pg` pool (up to 10 connections); the pooler (PgBouncer, transaction mode) accepts thousands of clients, direct connections are limited |
| Migrations (`prisma migrate deploy`) | Neon **direct** host | migrations use advisory locks, which are not reliable through transaction pooling |

**The application works in transaction pooling:**
- an interactive Prisma transaction holds one connection until it ends;
- `set_config(…, true)` (`lock_timeout`, `statement_timeout`) is local to the transaction;
- `SELECT … FOR UPDATE` works inside the transaction;
- parameterized `pg` queries use unnamed prepared statements.

Concurrency on the real pooled Preview connection is verified (see "Preview verification").

**TLS: `sslmode=verify-full`.**
- `pg` 8 (`pg-connection-string` 2.14) treats `sslmode=require` as `verify-full` and warns that `pg` 9 will switch
  to the weaker libpq meaning (encryption without certificate verification).
- The connection strings set `sslmode=verify-full` explicitly, so a driver upgrade cannot silently weaken TLS.
- Neon certificates are issued by a public CA, so the default Node.js trust store is enough. No code change.

**`channel_binding=require` has no effect with node-postgres.**
- `pg-connection-string` 2.14.1 does not read this parameter, and `pg` 8.23.1 enables SCRAM-SHA-256-PLUS only
  through the client option `enableChannelBinding`. Connections use SCRAM-SHA-256 inside verified TLS.
- Channel binding would add protection only if certificate verification were bypassed, which `verify-full`
  prevents, so it is not enabled. Its support through the Neon pooler is unverified.
- The parameter can stay in the string (`psql` honours it), but it does not mean it is enforced by the application.

**Known state (values are sensitive and not readable through the API):**
- `DATABASE_URL` has two records: Production only, and Preview only.
- **Preview** uses the pooled host: the string with `-pooler` was set in Vercel when the Neon `preview` branch was
  created.
  - The direct string, taken from Neon Connect with pooling switched off, is used only for migrations. The Vercel
    value was not changed.
  - Pooling is therefore not set up again. The stored secret has not been read back; the pooled concurrency test is
    the practical check.
- **Preview** uses `sslmode=verify-full` since 2026-11-27 (see "Preview verification").
- **Production** uses the pooled host with `sslmode=verify-full` since 2026-12-01. The owner set it from
  `neon connection-string … --pooled --ssl verify-full` (copied to the clipboard, never printed). Checked by a redeploy
  of the previous Production code before the merge: the `pg` `sslmode` warning, logged on every cold start with the
  old string, disappeared, and there were no connection errors.
- Strings from `neon connection-string` also contain `channel_binding=require`, which has no effect with
  node-postgres (see above).
- Channel binding is not added to the code.

### Function region

Neon runs in AWS eu-central-1 (Frankfurt). Vercel Functions run in `iad1` (Washington, D.C.) unless a region is
configured, so every query crossed the Atlantic.
- `vercel.json` sets `"regions": ["fra1"]`, the project-level default for all functions (`api` and `web`).
- The Function Region in the Project Settings is not changed. `vercel.json` is read from the commit being deployed.
- **Production runs in `fra1` since the merge (2026-12-01)**: deployment data `regions: ["fra1"]`, `region=fra1` in
  the logs (also for the internal requests from `web` to `api`), `x-vercel-id: fra1::fra1`. Warm catalog API
  requests measured from the client: 0.5–0.65 s in `iad1`, 0.25–0.4 s in `fra1`.
- The rollback is a revert of this line.
- The `region` field of the runtime logs shows the entry region for requests through the public domain even when the
  function runs elsewhere; the deployment data and `x-vercel-id` are the reliable signals.

### Preview verification (stage 5, 2026-11-27)

1. **`sslmode=verify-full`.** The owner set it on the Preview `DATABASE_URL`, pooled host kept. Deployment
   `dpl_DLdbEjPStUHaaN8X6Zjiyve9drci` (`aaa479c`): `GET /api/products` and `/api/checkout/options` answer 200,
   `POST /api/guest-session` answers 204. The runtime logs have no `pg` SSL warning and no TLS errors.
2. **Concurrency in `iad1`** (same deployment), through the pooled Preview connection:
   - one key, 10 parallel requests: 1 × 201 created and 9 × 201 replays, one order;
   - 10 keys in one session: 5 × 201, 2 × 429 and **3 × 503**.
   - The 503 responses were `57014` (`statement_timeout`) on `SELECT … FOR UPDATE`. Each create transaction held the
     session lock for about 1 s: the creates completed about 1 s apart, and one short query took about 300 ms.
     Through the queue the total wait passed 5 s (see "What bounds the wait in the session queue").
   - The invariants still held: exactly 5 orders, no duplicates, and the 503 responses created nothing.
3. **Region.** The API ran in `iad1`: deployment data `regions: ["iad1"]`, `region=iad1` in the logs,
   `x-vercel-id: fra1:iad1`. After `"regions": ["fra1"]`, deployment `dpl_GLuJ8BF9wUbwJ8jYYvy8cGPZK5oB` (`74ccabf`)
   shows `regions: ["fra1"]`, `region=fra1` and `x-vercel-id: fra1::fra1`. The main endpoints and the home page
   answer 200, `POST /api/guest-session` answers 204, and there are no errors or warnings in the logs.
4. **Latency**, median of 5 requests measured from the client:

   | Request | `iad1` | `fra1` |
   | --- | --- | --- |
   | `GET /api/checkout/options` (no database) | 89 ms | 110 ms |
   | `GET /api/products/:slug` (one query) | 404 ms | 125 ms |
   | `GET /api/products` | 401 ms | 141 ms |

5. **Concurrency in `fra1`:**
   - one key: 1 × 201 created and 9 × 201 replays with one id and one `Location`, 0.26–0.51 s;
   - 10 keys in one session: **5 × 201 and 5 × 429** (`Retry-After: 600`), no 503, 0.18–0.92 s;
   - the order numbers are consecutive, there are no duplicates, 500 or 503 responses, or client timeouts;
   - the owner reads every order (200, `no-store`); another session gets 404.
6. **Test data in Neon Preview:** 12 orders from the two concurrency runs (#3–#14), plus orders #1 and #2 from
   the stage 3 and 4 smoke tests. The test guest sessions expire on their own and are not deleted.

### Migration rollout runbook (Production)

Used for the stage 7 rollout and kept for later migrations. Rules: the migration is additive and applied **before**
the code that needs it; nothing else is deployed to `main` from the backup to the merge; every write to Neon
Production, every Vercel change and the merge get a separate approval from the owner.

Commands for Windows PowerShell, with the Neon CLI (`neon login` done; project `small-truth-78767567`, database
`sushi-shop`, role `sushi-shop_owner`). The connection string lives only in the process environment and is never
printed or written to `.env`.

1. **PR into `main`**: CI green on the pull request, no conflicts, no secrets in the diff.
2. **Backup branch, right before the migration** (a copy of the data, not an automatic rollback; restoring discards
   every later write, so steps 2–8 run without pauses; on Free the point-in-time history is only 6 hours):

   ```powershell
   neon branches create --project-id small-truth-78767567 --name pre-<migration> --parent production --no-compute
   ```

3. **Checks before the migration**, with the direct string:

   ```powershell
   Set-Location <repo>
   $env:DATABASE_URL = (neon connection-string production --project-id small-truth-78767567 --database-name sushi-shop --role-name sushi-shop_owner --ssl verify-full) | Select-Object -Last 1
   ([Uri]$env:DATABASE_URL).Host   # the direct host, without -pooler
   pnpm --filter api db:status     # exactly the expected pending migration(s)
   ```

   Plus any data precondition of the migration (for stage 7: no rows in `Order`), checked in a `READ ONLY`
   transaction. `prisma.config.ts` loads the root `.env` but does not override a variable that is already set, so the
   host printed by `db:status` is the check that the command reaches the right database.
4. **Apply**: `pnpm --filter api db:deploy`, then `pnpm --filter api db:status` ("Database schema is up to date"),
   `Remove-Item Env:DATABASE_URL`. In Windows PowerShell 5.1 pnpm's stderr shows as `NativeCommandError`; the exit
   code and the text decide.
5. **After the migration**: the current Production still serves the catalog (old code, additive schema), no new
   runtime errors.
6. **If the migration fails**: do not delete data. Production keeps running the old code. Inspect what was applied,
   then fix and mark it with `prisma migrate resolve`, or restore from the backup branch (nothing new has been
   written by the new code yet).
7. **Configuration changes** (environment variables) apply to new deployments only. Check them with a redeploy of the
   current Production code before the merge (`vercel redeploy <current production deployment> --environment
   production`), so a wrong value is found separately from the code change; rollback is Instant Rollback.
8. **Merge** through a merge commit with the reviewed head (`gh pr merge --merge --match-head-commit <sha>`), then the
   automatic Production deployment.
9. **Checks**: READY, the production domain, the commit and the region; pages and API; `POST /api/guest-session`
   from the production domain; ownership and origin checks without writes; runtime logs; the database is the
   Production branch and the Preview branch is unchanged. A test order is placed only with the owner's approval and
   deleted afterwards by a targeted script.
10. **Rollback after the merge**: Instant Rollback to the previous Production deployment (it keeps its own environment
    snapshot and works with the additive schema). After an Instant Rollback Vercel stops assigning the production
    domain to new deployments automatically until a deployment is promoted again. Once the new code has accepted real
    orders, fix forward instead of restoring the backup.
11. **Cleanup**: the backup branch is deleted after a period of stable operation, with the owner's approval.

### Production rollout, stage 7 (2026-12-01)

| Step | Result |
| --- | --- |
| PR #4 | CI green on `pull_request` (migrations on a clean database, schema diff, 159 unit, 180 API e2e, 456 web unit, 10 browser E2E), no conflicts with `main` |
| Before | Production `main` `696b455` in `iad1`: catalog only; `Order` and `OrderItem` empty, `GuestSession` missing; one pending migration |
| Backup | Neon branch `pre-orders-migration` (`br-fragrant-feather-bacum0pw`) from `production` at 16:07:53 UTC, LSN `0/1E94548`, no compute. **Kept**; delete after a period of stable operation, with the owner's approval |
| Migration | `20261124000000_orders_guest_sessions` applied by the owner at 16:59 UTC through the direct host with `verify-full`; status up to date; `GuestSession`, the new `Order` columns and the 4 CHECK constraints present; catalog unchanged (48 products, 8 categories); the old Production kept serving the catalog |
| `DATABASE_URL` | Production record changed by the owner at 17:11 UTC (pooled host, `verify-full`); the Preview record unchanged |
| Redeploy check | `dpl_3rvazit7En8SjycftdEw7ztFwWSo` (old code `696b455`, `iad1`): pages and API 200, no warnings or errors, the `sslmode` warning gone |
| Merge | merge commit `61a8f69` at 17:17 UTC; Production deployment `dpl_HaciU1rmGznGx3dR1bEHMQuM3NVb`, READY, `fra1` |
| Smoke checks | pages and API 200, unknown product 404; `/api/checkout/options` 200 with a CDN hit; `POST /api/guest-session` 204 with `HttpOnly; Secure; SameSite=Lax; Path=/api`; another session's order 404; `POST /api/orders` without a session 401; a foreign `Origin` 403; no runtime warnings or errors; the session was written to the Production branch, Preview unchanged |
| Test orders | two pickup orders placed by the owner in the browser: server prices and totals, one guest session, no duplicate keys; the result page, a reload, the cart and access from another browser checked by the owner. Both deleted afterwards by a targeted script (one transaction, matched by id, number, total, session and item count; items by cascade); sessions and catalog kept |
| WAF | rule extended to Production: Log, then 429 (see "Production tests") |

### Production rollout, stage 8a (2026-12-09)

By the same runbook. The migrations only add, and no environment variables changed, so steps 5–7 were not needed.

| Step | Result |
| --- | --- |
| Neon Preview | both migrations applied 2026-12-04 00:21 UTC through the direct host; existing orders and items unchanged (21 and 28, same digests); Vercel Preview with the real API: order created (201), a repeat with the same key replayed (`Idempotent-Replayed: true`), the same key with another body 422, `online_card` 400, the owner's order 200, another session, no cookie and a random id 404, a foreign `Origin` 403. One test order and its sessions stay on Preview |
| Old code on the new schema | the API e2e suite of `main` (`7d5d3b3`): 180 tests passed on a database with all five migrations; the PR #6 Preview (code of `main`) on the migrated Neon Preview: pages and API 200, 404, 401 |
| PR #7 | CI green on `pull_request` and `push` (`78c7378`), no conflicts with `main` |
| Before | Production `main` `7d5d3b3` in `fra1`; exactly the two 8a migrations pending; no orders, 8 categories, 48 products, 2 guest sessions; no name conflicts, other sessions or locks. Rechecked unchanged on 2026-12-09 |
| Backup | Neon branch `pre-payments-foundation` (`br-holy-sun-baad64n3`) from `production` at 2026-12-04 04:05 UTC, LSN `0/24FC6D8`, no compute; still usable on 2026-12-09, since Production data had not changed. **Kept**; delete after a period of stable operation, with the owner's approval |
| Migration | both migrations applied by the owner on 2026-12-09 at 00:24 UTC through the direct host with `verify-full`; status up to date; checksums equal to Neon Preview. Read-only check: 4 new tables (empty), 2 nullable `Order` columns, the enum values, 17 new CHECK constraints (all validated), 3 partial unique indexes (valid), `Payment_invoice_seq` (`MAXVALUE 99999999999999`, `NO CYCLE`); catalog unchanged (8 categories, 48 products, same digest) |
| Old code after the migration | Production `dpl_HyjT5HG4BsEmcVemJZ1k23hs6GHT` (`7d5d3b3`): pages and API 200, unknown product and order 404, `POST /api/orders` without a session 401, a foreign `Origin` and `Sec-Fetch-Site: cross-site` 403; no runtime warnings or errors; the database unchanged by these checks |
| Merge | merge commit `2b43c1f` at 00:41 UTC (pinned to the head `78c7378`); Production deployment `dpl_D5mX7LzXi8fBCCswX6ZH2bEkfdrn`, READY, `fra1`, on the production domain |
| Smoke checks | pages and API 200; `/api/checkout/options` offers `cash` and `card_on_delivery` only; unknown product and order 404; `POST /api/guest-session` 204 with `HttpOnly; Secure; SameSite=Lax; Path=/api`; another session's order 404; `POST /api/orders` without a session 401, with a session and `online_card` or an empty body 400, without `Idempotency-Key` 400, `text/plain` 415; a foreign `Origin` 403; no runtime warnings or errors. Read-only check afterwards: all of the above unchanged, no orders, one more guest session (from the smoke check), payment tables empty |
| Rollback | not needed. The target was Instant Rollback to `dpl_HyjT5HG4BsEmcVemJZ1k23hs6GHT`, which works with the new schema |

### Migration status

| Migration | Local / test | Neon Preview | Neon Production |
| --- | --- | --- | --- |
| `20261017000000_init` | applied | applied | applied |
| `20261028000000_kzt_minor_units` | applied | applied | applied |
| `20261124000000_orders_guest_sessions` | applied | applied | applied 2026-12-01 |
| `20261204000000_payment_enum_values` | applied | applied 2026-12-04 | applied 2026-12-09 |
| `20261204000100_payments_foundation` | applied | applied 2026-12-04 | applied 2026-12-09 |

## Order and payment status

`POST /orders` always sets `status = NEW` and `paymentStatus = UNPAID`; clients cannot set statuses. `OrderStatus` and
`PaymentStatus` are separate enums and stay separate: payment confirms money, the order status describes fulfilment.

### Requirements for the payment stage (stage 8)

Stage 8 adds a test online payment through **Halyk ePay** (see "Payment provider: Halyk ePay" below for the findings
behind these decisions). The rules hold for any provider, so that accounts (stage 9) and the admin panel (stage 10)
build on them without rework:

1. **One place for status transitions.** A server module defines the allowed transitions of `status` and
   `paymentStatus` and applies them inside a transaction with a row lock on the order. Notifications, the
   reconciliation job and later the admin panel change statuses only through it; no handler writes a status directly.
   Transitions only move forward: a provider answer that would move a payment back (for example `REJECT` after
   `AUTH`, see "Status lookup shows the last transaction") or an impossible transition (`CANCELLED` → `PAID`) is
   rejected and recorded, not applied.
2. **`OrderEvent` history from the start.** Every transition writes an event: order, type, old and new value, source
   (`SYSTEM`, `CUSTOMER`, `NOTIFICATION`, `RECONCILIATION`, later `ADMIN` with the user), time. Rejected transitions are
   recorded too. The admin panel shows this history, so it has to exist before the first payment status changes.
3. **The bank's status API is the only source of truth.** The customer's return to the shop (`backLink`,
   `failureBackLink`, URL parameters) proves nothing and changes nothing. The provider notification (`postLink`) is
   only a signal to check the status. A status answer is accepted only when it belongs to us (see "Reconciliation").
4. **Starting a payment** is idempotent like `POST /orders` (a key per attempt; a repeated request returns the same
   attempt), and only the order owner (`ownedBy`) can start it. Amount and currency come from the order in the
   database, never from the client.
5. **Bank operations (charge, cancel, refund) are never sent twice** (see "Bank operations").
6. **Reconciliation and expiry of unpaid orders.** A scheduled job, not the browser, closes the gaps: pending
   attempts and operations with an unknown outcome are checked against the status API, expired attempts and orders
   past the payment deadline are closed. The job is idempotent and safe to run concurrently with notifications (the
   row lock decides). It never deletes orders.
7. **Preview.** Preview deployments are behind Deployment Protection, so provider notifications need an agreed way
   through (for example Protection Bypass for Automation). This is a Vercel settings change and is decided with the
   owner.

### Decisions required before implementation

These questions stay open on purpose. Each one is decided with the owner **before** the sub-stage that depends on it
starts; the sub-stage does not begin with an assumption in its place.

| Question | Needed before | What has to be decided |
| --- | --- | --- |
| Scheduler for reconciliation and expiry | 8d | Vercel Schedules or Cron on the Hobby plan (available frequency), the protected internal endpoint and its secret; until then reconciliation runs only on `postLink` and `GET /orders/:id`. A Vercel settings change |
| Provider notifications on Preview | 8b (Preview checks of `postLink`) | How `postLink` reaches a Preview deployment behind Deployment Protection (for example Protection Bypass for Automation) and whether the WAF rule leaves the notification path alone. A Vercel settings change |
| Retention of online orders | 8a (schema of `Payment` and `PaymentOperation`) | **Decided 2026-12-03**, see "Personal data and demo orders", "Online orders (stage 8)" |

### Payment status model

`PaymentStatus` gets the values the flow needs; `AUTHORIZED` and `PAID` are separate:

| `paymentStatus` | Meaning |
| --- | --- |
| `UNPAID` | No online payment yet (also every order paid on delivery) |
| `PENDING` | A payment attempt is open: the customer is on the bank's page or the result is not known yet |
| `AUTHORIZED` | The bank holds the money (`AUTH`), nothing is charged yet |
| `PAID` | The money is charged (`CHARGE`). Only this status means paid |
| `FAILED` | The last attempt was declined or expired; a new attempt is allowed until the payment deadline |
| `CANCELLED` | An authorization was cancelled: the money was held and released, never charged |
| `REFUNDED` | A charged payment was fully refunded |

- **Two-step terminal** (the shared test terminal is configured this way): `AUTH` → the server charges automatically
  right away → `CHARGE` → `PAID`. `AUTHORIZED` lasts about 1–2 s, longer only while a charge has an unknown outcome.
- **One-step terminal**: the bank answers `CHARGE` directly, which maps to `PAID` without `AUTHORIZED`.
- The mode is a provider setting; the mapping of bank statuses is the same for both modes:

  | Bank `statusName` | `paymentStatus` |
  | --- | --- |
  | `AUTH` | `AUTHORIZED` (then the automatic charge) |
  | `CHARGE` | `PAID` |
  | `REJECT` with a final `reasonCode` | `FAILED` |
  | `CANCEL` | `CANCELLED` |
  | `REFUND` | `REFUNDED` |
  | `resultCode` 102 after the token expired | the attempt is `EXPIRED`, `paymentStatus` → `FAILED` |
  | non-final codes (−31, 454, 690, 2656, 1609), unknown `statusName` | no change, checked again later |

- **What the customer sees** on the order page: `PENDING` and `AUTHORIZED` both read «Оплата подтверждается»; the page
  polls `GET /orders/:id`. `PAID` reads as paid, `FAILED` offers a new attempt while the deadline allows it.

### Payment attempts, deadlines and late payments

- **One `Payment` row per attempt**, with its own `invoiceId`. A new attempt is allowed while the order is `NEW` and
  before its payment deadline, when no attempt is open (`PENDING`, `AUTHORIZED`) and no money was ever held, charged
  or refunded on the order (`checkStartAttempt`). A declined attempt whose token is still valid does not block a new
  one: the customer may retry right away.
- **Money reported by the bank is always recorded**, even when it is a double payment (money arrives on an old
  attempt while another attempt already holds money). The transition module flags it as `DUPLICATE_PAYMENT` in
  `OrderEvent`; releasing the extra money (cancel or refund) is stage 8b. For this reason the database allows at most
  one `PENDING` attempt per order (partial unique index), not one `AUTHORIZED`: an index must never block recording
  what the bank already did.
- **Payment token: 20 minutes.** An attempt the customer abandoned leaves no trace at the bank (cancelling on the
  bank's page does not register anything and calls neither `backLink` nor `failureBackLink`). It is closed as
  `EXPIRED` when the status API still answers 102 after the token expired (with a margin: 21–25 minutes). After expiry
  the bank page shows «время оплаты истекло» and creates no transaction (checked).
- **Payment deadline of the order: 30 minutes.** An online order without `PAID` by then is cancelled through the
  transition module (`CANCELLED`); an open attempt is closed after its token expired.
- **Late payment** (the bank confirms money for an order that is already `CANCELLED`): the order is not restored.
  - `AUTH`: no charge; the authorization is cancelled automatically (checked: the full amount is released).
  - `CHARGE` (one-step terminal): an automatic full refund.
  - Both are recorded as `OrderEvent` with the rejected transition.
- **Refunds in stage 8**: only the automatic refund of a late charge. Manual refunds, including partial ones, are
  started from the admin panel in stage 10 through the same operations journal.

### Bank operations: charge, cancel, refund

Every operation goes through a `PaymentOperation` journal: payment, type (`CHARGE`, `CANCEL`, `REFUND`), status
(`REQUESTED`, `SUCCEEDED`, `FAILED`, `UNKNOWN`), bank code, number of status checks, times.

- The operation is recorded as `REQUESTED` in a database transaction **before** the request to the bank; that
  transaction is committed, and the request to the bank runs **outside any database transaction and without row
  locks**. The outcome is written by a new transaction. A request is sent once per operation: after `FAILED` a new
  operation is created.
- A repeated call of the same type returns the existing unfinished or successful operation and sends nothing. Partial
  unique indexes allow **at most one unfinished operation of any type per payment** (charge, cancel and refund never
  run in parallel) and at most one successful operation of each type (full refunds only in stage 8).
- The bank is not relied on to deduplicate: a repeated charge or cancel answered `success` again, a repeated refund
  answered code 1609 (see "Sandbox checks").
- **Timeout, network error, 5xx, code 1609 or a non-final code**: the operation becomes `UNKNOWN` and is **not resent**.
  The outcome is decided by the status API only: the target `statusName` (`CHARGE`, `CANCEL`, `REFUND`) → `SUCCEEDED`
  and the transition is applied; the previous status after several checks → `FAILED`, and only then a new request is
  allowed.
- **An unknown outcome is never assumed to be a success.** `UNKNOWN` becomes `SUCCEEDED` only when the status answer
  can be matched reliably to this very operation: it passes every reconciliation check, it is for the transaction `id`
  the operation was sent for, its `statusName` is the operation's target, its amounts are consistent (`orgAmount`, and
  `payoutAmount` for cancel and refund), and no other unfinished operation of this payment could have produced it. If
  any of this cannot be established, the operation stays `UNKNOWN`, nothing is resent and no status is changed; it is
  recorded as an `OrderEvent` and left for the owner (later the admin panel) to resolve.
- Operations use the bank's transaction `id`, stored at the first confirmed `AUTH` or `CHARGE` of the attempt.

### Reconciliation with the bank

A status answer is accepted only when `resultCode` is 100 or 101 (a 102 answer also carries our `terminalID`) and all
of these match the attempt: `invoiceID`, transaction `id` once known, `terminalID`, `currency = KZT`, the amount and the
attempt id in `data`.

- **Amount**: compared by `orgAmount`, because `amount` becomes 0 after a refund; for `CANCEL` and `REFUND` the
  `payoutAmount` must equal it too. Conversion: `Math.round(Number(orgAmount) * 100) === amountMinorUnits`.
- **Status lookup shows the last transaction** of an invoice, not the successful one. A second payment on a paid
  invoice is declined with `3240 Duplicate transaction` and then hides the successful `AUTH` from the status API.
  Therefore an `invoiceId` is never reused, the transaction `id` is stored at the first confirmation, and a later
  `REJECT` never lowers a payment status.
- **When it runs**: on `postLink`; on `GET /orders/:id` for an order in `PENDING` or `AUTHORIZED` (rate-limited); and
  in the scheduled job for attempts past the token lifetime, operations in `UNKNOWN` and orders past the deadline.
  The scheduler is decided before stage 8d (see "Decisions required before implementation").

### Implementation: stage 8a

Schema, `OrderEvent` and the transition module; no endpoints and no provider yet (stage 8b).

- **Migrations.** `20261204000000_payment_enum_values` adds `PaymentMethod.ONLINE_CARD` and
  `PaymentStatus.AUTHORIZED`/`CANCELLED` on its own: a value added with `ALTER TYPE … ADD VALUE` cannot be used in the
  same transaction, and the next migration refers to them in CHECK constraints. `20261204000100_payments_foundation`
  adds `Payment`, `PaymentOperation`, `PaymentWebhookEvent`, `OrderEvent`, the nullable `Order.paymentDueAt` and
  `Order.paymentFinalizedAt`, the sequence `Payment_invoice_seq`, partial unique indexes and CHECK constraints (listed
  in the comments of the models in `schema.prisma`). Both only add: existing orders keep their values and pass the
  new constraints (checked on a database with existing orders before applying them).
- **Partial unique indexes are plain SQL in the migration**, like the CHECK constraints. Prisma 7.10 has them only
  behind the `partialIndexes` preview feature, and with it `migrate diff` reported the index as changed on every run,
  because PostgreSQL stores the predicate in a normalized form (`status = ANY (ARRAY[…])`). Without the preview
  feature Prisma ignores these indexes, and the CI check "schema matches the migrations" stays clean (checked three
  times in a row on a fresh database and after an upgrade).
- **Online payment is stored but not offered.** `PAYMENT_METHOD_CODES` covers every `PaymentMethod` (orders with any
  method can be shown); `CHECKOUT_PAYMENT_METHODS` lists what the customer may choose. `GET /checkout/options` and
  `POST /orders` use only the latter, so `online_card` is still rejected with 400 until stage 8c.
- **`OrderTransitions`** (`src/payments/order-transitions.service.ts`) applies the rules of
  `src/payments/payment-states.ts`:
  - every method runs inside the caller's short transaction (`transaction()`: `READ COMMITTED`, lock and statement
    timeouts) and first locks the order row (`SELECT … FOR UPDATE`). This is the only lock per order, so all
    transitions of an order are serialized and cannot deadlock;
  - the order's `paymentStatus` is never set directly: it is derived from the attempts after every change, by money
    (charged, then held, then open, then refunded, cancelled, failed), and reflects the money even on a cancelled order;
  - a rejected transition is a normal result, not an exception: the `REJECTED` event is written in the same
    transaction and kept when the caller commits. Only database errors roll back, and then the change and its events
    go together;
  - bank operations: `startOperation` (returns the existing operation on a repeat), `completeOperation` (an `UNKNOWN`
    outcome becomes `SUCCEEDED` only with status API evidence for the same transaction and the operation's target
    state), `recordStatusCheck`.
- **`paymentFinalizedAt`** is set when the payment becomes final (a final status, no open attempt, no unfinished or
  `UNKNOWN` operation), restarts when the final status changes (a refund after a charge: 90 days from the refund), and
  is `NULL` while an operation runs. A CHECK constraint forbids it for `UNPAID`, `PENDING` and `AUTHORIZED`.
- **`invoiceId`** comes from `nextInvoiceId()`; the environment digit is configured in stage 8b.

### Payment provider: Halyk ePay

Chosen after a spike on 2026-12-03 against the official documentation and the public sandbox (published test
credentials, test cards entered by the owner on the bank's page; no project code, database or infrastructure was
involved).

**Payment flow: the payment page through `halyk.pay()`.**
- The server requests a payment token per attempt (`scope=payment`, with `invoiceID`, amount, currency, terminal,
  `postLink`, `failurePostLink` and a random `secret_hash`); the browser receives the payment object and calls
  `halyk.pay()`, which redirects to the bank's page. Card data, 3-D Secure and Apple Pay stay on the bank's side.
- The bank's script is loaded only on the payment step, its URL comes from configuration (CSP allows that host).
- The payment object, including the payment token and `postLink`, travels in the URL of the bank's page. This is
  accepted: the token lives 20 minutes and only pays this invoice.
- Not chosen: the widget (an iframe whose result arrives by `postMessage` and proves nothing; no Apple Pay) and payment
  links (they require the customer's email and phone and send messages there; a separate terminal; lifetime in days).
  Payment links may fit "send a link from the admin panel" later.

**Endpoints** (taken from configuration; the documentation and reality differ):
- Token: `https://test-epay-oauth.epayment.kz/oauth2/token` (both token URLs given in the documentation are dead:
  404 and 405). Production: `https://epay-oauth.homebank.kz/oauth2/token`.
- Status: `https://test-epay-api.epayment.kz/check-status/payment/transaction/:invoiceID`; operations:
  `.../operation/:id/charge|cancel|refund` on the same host (`testepay.homebank.kz` from the documentation does not
  answer). Production: `https://epay-api.homebank.kz`.
- Payment script: `https://test-epay.epayment.kz/payform/payment-api.js`, production
  `https://epay.homebank.kz/payform/payment-api.js`.
- The sandbox occasionally does not answer (one connection timeout during the spike): timeouts and the "unknown
  outcome" handling above are required, not optional.

**`invoiceId`**: digits only, 6–15, unique, and the last 6 digits must stay unique. Neither the order UUID nor the
order number fits. Each attempt gets `sequence * 10 + environment digit` padded to 15 digits (Production 1, Preview 2,
local 3): the shared test terminal is used by Production, Preview and every other developer. The attempt id is also
sent in `data` and checked on every status answer.

**Amounts**: tenge with up to two decimals. Sent as a string built from integers, never from a float:
`` `${Math.floor(m / 100)}.${String(m % 100).padStart(2, '0')}` `` (`740050` → `"7400.50"`, accepted and returned as
`7400.5`). The amount is validated on our side before the token request: the token endpoint accepts even 0.

**`postLink`**: method, format, retries and signature are not documented and could not be observed locally (the bank
cannot reach `localhost`); they are checked on Preview. Handling: the route is
`POST /api/payments/halyk/notify/:paymentId`, exempt from the `Origin` check; `secret_hash` (random per attempt,
stored as a hash) is compared in constant time; the body is never logged (it carries the customer's name, email,
phone, IP and card mask); the status is then read from the status API. Retries are not guaranteed, so reconciliation
does not depend on it. Every received notification is
recorded in `PaymentWebhookEvent` (payment, time, whether `secret_hash` matched, the processing result, a hash of the
body; never the body itself), so repeated and late deliveries stay visible.

**Personal data from the bank** (name, email, phone, IP, card mask in `postLink` and status answers) is neither stored
nor logged; only the transaction id, statuses, codes and amounts are kept.

### Sandbox checks (2026-12-03)

Shared test terminal, published test credentials and cards. Before every operation the transaction was checked to be
ours (`invoiceID`, transaction `id`, terminal, `KZT`, amount, attempt id in `data`, expected `statusName`).

| Scenario | Result | `statusName` | Code | Amounts |
| --- | --- | --- | --- | --- |
| Successful payment | 100 | `AUTH` (two-step terminal) | 0 | sent `7400.00`, returned `7400` |
| Locked test card | 101 | `REJECT` | 471 | `7400` |
| Leaving the bank page (its "back" button or the browser's) | 102 | — | — | no transaction, no `backLink`/`failureBackLink` |
| Fractional amount | 100 | `AUTH` | 0 | sent `7400.50`, returned `7400.5` |
| Same `invoiceID` after a decline | 100 | `AUTH`, a new transaction | 0 | the status API now shows it instead of the `REJECT` |
| Same `invoiceID` after a success | 101 | `REJECT` | 3240 "Duplicate transaction" | hides the earlier `AUTH` |
| Paying with an expired token (after 20 min) | 102 | — | — | «время оплаты истекло», `failureBackLink` |
| `AUTH` → charge | HTTP 200 `code 0` | `CHARGE` | 0 | `orgAmount 7400.5` |
| Repeated charge | HTTP 200 `code 0` | `CHARGE`, unchanged | — | — |
| `AUTH` → cancel | HTTP 200 `code 0` | `CANCEL` | 0 | `payoutAmount 7400` |
| Repeated cancel | HTTP 200 `code 0` | `CANCEL`, unchanged | — | — |
| Charge after cancel | HTTP 400 | `CANCEL` | 1295 "status is not AUTH or CHARGE" | — |
| `CHARGE` → full refund | HTTP 200 `code 0` | `REFUND` | 0 | `amount 0`, `orgAmount 7400.5`, `payoutAmount 7400.5` |
| Repeated refund, charge after refund | HTTP 400 | `REFUND` | 1609 "transaction is locked, being processed" | ambiguous, treated as unknown |

- Bank operations answered in 0.5–1.7 s; an `AUTH` stayed `AUTH` for at least 45 minutes without our action.
- Not checked: a one-step terminal (the test terminal is two-step), real timeouts, partial refunds, the `postLink`
  format (on Preview, stage 8b).

## Personal data and demo orders

The shop is a demo: orders are stored for real, but nobody fulfils them. Name, phone and address in an order are still
personal data, so:

- **The customer is told before submitting.** One unobtrusive note under the submit button (linked to it with
  `aria-describedby`): «Демонстрационный проект. Заказы не выполняются.» The order page says the same.
- **Retention period: 30 days, cleanup is manual.** Older orders are deleted by the owner with a manual command; there
  is deliberately no schedule and no automatic deletion of all orders. 30 days is the established retention period,
  not a guarantee that an order disappears exactly when it expires: it stays until the next manual run.

  ```bash
  pnpm --filter api db:purge:orders                        # preview: what would be deleted (nothing is changed)
  pnpm --filter api db:purge:orders --apply                # delete unpaid orders older than 30 days
  pnpm --filter api db:purge:orders --older-than-days=7 --apply
  ```

  - One transaction: orders older than the limit (their items by cascade), then guest sessions that have expired and
    have no orders left. Sessions still in use are kept.
  - **Only orders without money involved**: payment on delivery (`CASH`, `CARD_ON_DELIVERY`, listed explicitly) and
    payment status `UNPAID`. Orders with an online payment method (stage 8) or any other payment status (`PENDING`,
    `AUTHORIZED`, `PAID`, `FAILED`, `CANCELLED`, `REFUNDED`) are never deleted by it, and their expired guest session
    is kept too. This command stays as it is in stage 8.
  - The command prints the database host and name and the counts only: no personal data, no connection string.
  - For Neon it is run by the owner with the direct connection string set only for the command, like migrations
    (see "Migration rollout runbook", step 3).
- **Online orders (stage 8), decided 2026-12-03.** A policy for the sandbox/demo; it is reviewed before real payments.
  - An online order whose payment is **final** is kept for **at least 90 days after the payment became final**. Final
    means: the order's payment status is `PAID`, `FAILED`, `CANCELLED` or `REFUNDED`, and the order has no open
    attempt, no active authorization (`AUTHORIZED`), no unfinished bank operation and no operation in `UNKNOWN`. The
    time the payment became final is stored on the order, so the 90 days are counted from it, not from `createdAt`.
  - An order with an active authorization, an unfinished bank operation or an operation in `UNKNOWN` is **never
    deleted** until its state is reliably resolved through the bank's status API (or by the owner).
  - After the 90 days a **separate manual cleanup** may delete such orders together with their related records. There
    is no automatic or scheduled cleanup of online orders.
  - `Payment`, `PaymentOperation`, `PaymentWebhookEvent` and `OrderEvent` are never deleted on their own, only
    together with their order in that cleanup.
  - The payment deadline (30 minutes) cancels an unpaid online order through the transition module; it **never
    deletes** the order.
- **Personal data never reaches logs or caches**: the API does not log request bodies, and the order page loads the
  order in the browser (see "Frontend: order submission and result page").

## Frontend: checkout options (stage 6a)

- The checkout form loads `GET /api/checkout/options` in the browser (`useCheckoutOptions`, `cache: "no-store"`),
  in parallel with the cart price check. The frontend has no fee, currency or limit constants and no fallback tariff.
  It only keeps labels per code (`apps/web/lib/checkout-options.ts`); a code without a label is dropped and never
  selected, by default or otherwise.
- The response is validated with Zod (`currency` must be `KZT`, fees are non-negative integers). An unexpected
  response is an error, like a network failure, a 429 or a 503: the form shows a message with "Повторить" and the
  order cannot be submitted. There is no automatic retry, so a failing API does not cause a request loop. A newer
  request or unmounting aborts the previous one, so a late response is never applied.
- The total is computed on every render in integer tiyn: `cart.totalMinorUnits + fee of the selected method`
  (`computeCheckoutTotal`). The cart keeps one sum (`totalMinorUnits`); tenge for display are derived from it.
  Stage 6b sends the same value as `expectedTotalMinorUnits`.
- Submitting is possible only when the cart is verified, the options came from the latest request, the selected
  delivery and payment methods are among the available ones and the total does not exceed
  `maxOrderTotalMinorUnits`. While options reload, the last ones stay on screen but do not count as confirmed.
- If the selected method is missing from fresh options, the value is cleared rather than replaced, and the address
  errors are cleared with it; the customer picks again. With no supported delivery or payment methods the form
  explains that ordering is unavailable.
- "Картой на сайте" is a disabled design placeholder ("Скоро") with its own radio group name: it is not a form value
  and never reaches an order. Online payment will arrive as a regular method from the API.

Verified on Preview (commit `31775f5`, Next.js 16.4.6, body-parser 2.4.0): both services build, the install uses the
lockfile as is; `GET /api/checkout/options` returns the server tariffs (courier 700 ₸); `/`, `/catalog`, `/about`,
`/checkout` and a product page return 200 and an unknown product returns HTTP 404; the path without `/api` is not
routed to the API; the checkout client bundle calls the relative `/api/checkout/options` and contains no fee
constants, `NEXT_PUBLIC_API_URL` or local API address; no runtime errors or warnings. No orders were created in the
Preview database. The interactive checkout UI (tariff and total, states, layouts) was checked manually against the
local stack.

## Frontend: order submission and result page (stage 6b)

The browser sends all state-changing requests itself (same origin, `/api`): the HttpOnly guest cookie (`Path=/api`)
and `Origin` are added by the browser, and the WAF counts the customer's IP, not the Next.js server.

**Submission** (`useOrderSubmission`, pure helpers in `apps/web/lib/order-request.ts`, `order-outcome.ts`,
`pending-order.ts`):

1. The body is built from the validated form, `cart.items` and the total on screen
   (`expectedTotalMinorUnits = checkoutTotal.totalMinorUnits`) with a fixed field order, so the same data always gives
   the same JSON string. The server still decides the final price (`409 CART_CHANGED` on a mismatch).
2. A new intent (a body different from the pending one) gets a new `Idempotency-Key` (`crypto.randomUUID()`), and
   `POST /guest-session` is called before its first attempt. Retries of the same body reuse the key and do not create
   a new session unless the server answers 401.
3. Before the first `POST /orders`, `{ key, body, savedAt, orderId: null }` is written to `sessionStorage`
   (`sushi-shop:pending-order:v1`). It holds only what is sent; the cookie never reaches JS storage. A record that is
   corrupt, of another shape or older than 24 hours is deleted and never sent.
4. A synchronous guard ignores a second submit while one is in flight; the form is a disabled `<fieldset>` while
   sending, and the summary shows the pending request's total.

**Classifying a response.** The status is read first, our error body is optional (WAF and platform errors use other
formats). The server checks the key before prices, availability and limits, so the outcome is known for:

| Response | Meaning | Client action |
| --- | --- | --- |
| 201 | created; id from the body, or from `Location` if the body is unusable | record gets `orderId`, ordered quantities leave the cart, `router.replace('/orders/{id}')` |
| 400 `VALIDATION_FAILED`, 409, 422 `ORDER_TOTAL_LIMIT_EXCEEDED`, our 429 | no order with this key in this session | record deleted, form editable; cart and options refreshed (409, 422) or field errors set (400); the next attempt gets a new key |
| 401 | no session | `POST /guest-session`, one retry with the same key |
| 422 `IDEMPOTENCY_KEY_REUSED` | the key belongs to another session or content: an order may exist | form stays read-only, record kept, no new key; "Оформить заново" first warns that a second order may be created, and only the confirmation discards the record (the new key appears on the next submit) |
| network error, 20 s timeout, 5xx not in our format, 201 without an id | unknown: an order may exist | automatic retries with the same key and body after 1 s and 2 s (`Retry-After` up to 5 s is used instead), then read-only form with "Повторить отправку" |
| our 503 `SERVICE_UNAVAILABLE` | nothing created by this attempt | the same automatic retries |
| WAF 429 (no `Retry-After`) | nothing created by this attempt | no automatic retry; the message does not promise a wait time |
| 400 key errors, 403, 413, 415 | rejected before orders are touched | generic message; says nothing about earlier attempts |

A definite answer clears the uncertainty of earlier lost attempts. After a reload, a record without `orderId` is
resent once automatically ("Проверяем ранее отправленный заказ…", the form shows the sent data); a record with
`orderId` shows a link to that order instead of sending anything.

**Cart.** Only after 201, and only the ordered quantities are removed (`removeOrdered`): items added during sending
stay. Whether an order has already been subtracted is recorded next to the cart in `localStorage`
(`sushi-shop:ordered:v1`, last 20 orders, 7 days), shared by all tabs, so a repeated 201 (reload, replay, a duplicated
tab that copied `sessionStorage`) never subtracts twice. `CartProvider` listens to `storage` events: a tab with a stale cart takes the newer version instead of writing
the ordered items back.

**Result page `/orders/[id]`.** The server shell reads the id from `params` inside `Suspense`; the order is loaded in
the browser with `GET /api/orders/:id` (`no-store`), because the cookie is not sent to page requests and personal data
must not pass through page rendering or caching. Only server data is shown (never the retry buffer); totals, statuses
and items come from the response. A non-UUID id is "not found" without a request; 404 (missing, foreign order, expired
session) has one message; other failures show "Повторить". Dates are shown in `Asia/Almaty`
(`apps/web/lib/shop-config.ts`), unknown status or method codes get a fallback label, text is rendered as text only.
`generateStaticParams` returns one placeholder id (not a UUID, so its page shows "not found" without a request):
Cache Components needs at least one path, as on product pages. Real ids are not limited (`dynamicParams` stays on)
and are rendered per request; the server never sees order data. The header reads `usePathname()` outside
`Suspense`, which keeps unknown dynamic params from getting a prebuilt shell: that is what gives unknown products a
real HTTP 404 on the first request. Moving those reads into `Suspense` was tried and reverted: the product fallback
shell is then sent first with status 200 (a "soft 404" with `noindex`). The page sets `robots: noindex`. Opening the order removes its retry record.

**Known limitations.**

- `/checkout/options` is cached by the CDN for up to 60 s (`s-maxage`): after a fee change a customer may see
  `CART_CHANGED` until the cache expires. Fees change only with a deployment.
- Two tabs checking out the same cart create two intents with different keys and can produce two orders; the
  per-session limit bounds this. A server-side cart would be needed to prevent it.
- A guest session that expires (7 days) before a pending retry turns the retry into `IDEMPOTENCY_KEY_REUSED`; the
  order may exist but is no longer readable from this browser.
- Next.js keeps a left page hidden (`Activity`) and runs its effects again when it is shown; the submission hook resets
  its state on cleanup and rereads the record, so a returning visit never shows a stale "sending" or "created" state.

**Tests.** Unit and component tests (Vitest) cover the request builder, response classification, retry buffer,
submission hook (double submit, retries, 401, conflicts, reload recovery, unmount), checkout integration, result page
and cross-tab cart sync. Browser E2E tests (Playwright, `apps/web/e2e`, `pnpm --filter web e2e`) run a production
build of Next.js with NestJS against a separate local database `<db>_e2e_test` (created, migrated and seeded before the
run, orders and sessions removed after it): pickup from a product card, courier, reload and Back, owner versus another
browser session, cross-tab cart update, double submit, a lost 201, an unknown outcome resolved after a reload and
`409 CART_CHANGED`, plus the homepage menu and the minimum quantity on checkout. Chromium is the main engine; the
`@smoke` scenario can also run in Firefox and WebKit with `E2E_ALL_BROWSERS=1`. All suites run in CI on every push
(see "Continuous integration").

**Preview.** Verified on Preview (isolated Neon Preview branch): a pickup and a courier order from the browser, owner
access by cookie (`GET /api/orders/:id` is 404 without the cookie and from another session), an idempotent replay with
the same key, a real HTTP 404 for unknown products on the first request, cart and checkout on mobile, tablet and
desktop widths. Fixes from the manual check: the homepage menu and the checkout recommendations are loaded per request
(`connection()`), because `API_URL` is not available during the Vercel build and an API error had been prerendered
into the static shell; in the cart drawer and on checkout the quantity cannot go below 1 (removal only by the delete
button, the catalog keeps removing at 0); narrow cart items and summary footers choose their layout by container
width.

## Continuous integration

`.github/workflows/ci.yml` runs on every push, every pull request and manually (`workflow_dispatch`), with no
secrets and no access to Neon, Vercel or Production:

| Job | Checks |
| --- | --- |
| API | `prisma generate`, migrations on the clean container database and `prisma migrate diff` against `schema.prisma`, oxlint, `tsc`, unit tests, API e2e tests, build |
| Web | ESLint, `next typegen` + `tsc`, unit and component tests |
| Browser E2E | Playwright (Chromium) on a production build of Next.js with the real API |

The API and browser E2E jobs get their own PostgreSQL 18 container. The test suites create their databases
(`*_test`, `*_e2e_test`) from `DATABASE_URL`, apply the migrations to them (`prisma migrate deploy`) and refuse any
other name or a non-local host for the browser tests.

## Stages

| # | Stage | Status |
| --- | --- | --- |
| 1 | API foundation: unified error format, request body limit, `GET /checkout/options` | done |
| 2 | Migration, guest session, origin check | done (Preview and Production verified) |
| 3 | `POST /orders`: validation, pricing, transaction, idempotency, per-session limit | done (Preview and Production verified) |
| 4 | `GET /orders/:id`, access check | done (Preview and Production verified) |
| 5 | Infrastructure: WAF rule, connection settings (`verify-full`, pooling), function region, Preview checks; Production rollout runbook | done (Preview 2026-11-27, Production 2026-12-01) |
| 6a | Frontend: delivery fees from the API, dev rewrite | done (Preview and Production verified, see "Frontend: checkout options") |
| 6b | Frontend: order submission, retries, order result page | done (Preview and Production verified, see "Frontend: order submission and result page") |
| 7 | Production readiness: stable tests, CI, documentation, personal data of demo orders; the merge and the rollout (runbook) | done (released 2026-12-01, see "Production rollout, stage 7") |
| 8 | Test online payment through Halyk ePay (provider chosen after the sandbox spike of 2026-12-03, see "Requirements for the payment stage"). Sub-stages: 8a schema, `OrderEvent`, transition module; 8b provider client, starting a payment, `postLink`, bank operations; 8c frontend; 8d reconciliation and expiry; 8e rollout | in progress: 8a done (released 2026-12-09, see "Production rollout, stage 8a"); next 8b |
| 9 | Customer accounts: sign-up and sign-in, email verification, password reset, order history, linking guest orders | — |
| 10 | Admin panel: products, orders and statuses, users, role-based access | — |
| 11 | Final testing and polish | — |
