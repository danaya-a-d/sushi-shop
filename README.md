# Sushi Shop

**Live demo: [sushi-shop-jet.vercel.app](https://sushi-shop-jet.vercel.app/)**

A full-stack sushi ordering application: a Next.js storefront backed by a NestJS REST API and a PostgreSQL database,
deployed as a single Vercel project with two services under one domain. It is a portfolio project in active
development: the catalog, cart and guest checkout work end to end against the real API, from the cart to the order
page (see [Project status](#project-status)). Orders are stored for real, but the shop is a demo: no restaurant
fulfils them.

## Features

- **Catalog from PostgreSQL** served through a REST API (NestJS + Prisma). Categories, category filtering and
  cursor-based pagination with a "Show more" button (48 products in the demo data).
- **Product pages** with details, nutrition values and related products.
- **Shopping cart** in a header drawer: quantity changes, item removal, persistence in `localStorage`. On load and
  before checkout the cart re-checks current prices and availability through the API, so stale prices or removed
  products never silently end up in the total.
- **Checkout form** built with React Hook Form and Zod: field validation, delivery (pickup / courier) and payment
  (cash / card on delivery) selection, address fields that depend on the delivery method, and a live total including
  the delivery fee from the API.
- **Guest orders with safe retries**: the order is created on the server, which recalculates prices and the total.
  Every submission carries an `Idempotency-Key`; a lost response or a page reload resends the same request and gets the
  same order back, so double clicks and flaky networks never create duplicates. Errors (changed prices, unavailable
  products, rate limits, an unreachable server) are explained in the form without losing the entered data.
- **Order page** `/orders/[id]`, visible only in the browser that placed the order (guest session cookie checked by
  the API), with server totals, statuses and the time in the restaurant's time zone.
- **Money handled in KZT** (Kazakhstani tenge, `₸`). Amounts are stored as integers in minor units (1 ₸ = 100 tiyn)
  in PostgreSQL and in the API, and converted to tenge in a single place on the frontend, which avoids rounding errors.
- **Resilient UI**: loading skeletons, error boundary, custom 404 page, explicit states for an unreachable API,
  unavailable products and empty results.
- **Responsive layouts** for mobile, tablet and desktop, semantic HTML and accessible interactive elements (the cart
  is a native `<dialog>`).
- **Tested**: 450+ frontend unit/component tests (Vitest, React Testing Library), 330+ backend unit and API
  end-to-end tests against a real PostgreSQL test database, and browser end-to-end tests of the storefront and checkout
  (Playwright) on a production build with the real API and a separate database. All of them run in GitHub Actions on
  every push and pull request.

## Tech stack

| Area | Technologies |
| --- | --- |
| Frontend | Next.js 16 (App Router, Server Components, Cache Components), React 19, TypeScript, Tailwind CSS v4, React Hook Form, Zod |
| Backend | NestJS 12, Prisma 7 (`@prisma/adapter-pg`), PostgreSQL, TypeScript (ESM) |
| Database | PostgreSQL 18 — local Docker Compose, [Neon](https://neon.com) in production |
| Testing | Vitest, React Testing Library, Supertest API e2e tests, Playwright browser e2e tests |
| Tooling | pnpm workspaces (monorepo), ESLint, oxlint, Docker Compose, GitHub Actions |
| Deployment | Vercel Services (Next.js + NestJS in one project and domain), Neon |

## Architecture

```text
apps/
  web/    Next.js storefront
  api/    NestJS REST API + Prisma schema, migrations and seed data
```

```text
Browser ──► /            ──► web (Next.js)
        └─► /api/*       ──► api (NestJS) ──► PostgreSQL (Neon)
web (server components) ──► api, through a Vercel Service Binding
```

- Server Components fetch catalog data from the API on the server; Client Components are used only where interactivity
  is needed (cart, filters, checkout form).
- The browser always calls the API on the same origin under `/api`, so it needs no CORS. On Vercel `vercel.json`
  routes `/api/*` to the `api` service; locally a Next.js rewrite (`next.config.ts`, outside Vercel only) proxies
  `/api/*` to `API_URL` without changing the path, and NestJS runs with `API_PREFIX=/api`. Paths, the guest session
  cookie (`Path=/api`) and `Location` headers are the same in both environments.
- Catalog API: `GET /categories`, `GET /products` (cursor pagination), `GET /products/:slug`,
  `GET /products/:slug/related`, `GET /products/by-ids` (cart price check). Checkout and orders:
  `GET /checkout/options`, `POST /guest-session`, `POST /orders`, `GET /orders/:id` (see
  [`docs/orders-architecture.md`](docs/orders-architecture.md)). Responses are validated on the frontend with Zod
  schemas.
- Business logic (cart totals, delivery fee, money conversion, API mapping) lives in plain TypeScript modules, separate
  from presentation components.
- Orders are created in one database transaction with idempotency, a per-session rate limit and CHECK constraints
  for money and address rules; the browser sends them itself (same origin), so the guest cookie and the WAF limit work
  per customer.

## Project status

**Implemented**

- Homepage, catalog, product pages, about page, custom 404.
- Catalog API with filtering and cursor pagination; real data from PostgreSQL.
- Cart with price/availability re-validation; checkout form with validation.
- Guest checkout: server-side order creation, idempotent retries, order page for the owner.
- Vercel Services deployment (Next.js + NestJS under one domain) with Neon: released to Production on 2026-12-01
  (stage 7). Functions run in `fra1` next to the database, the application connects through the Neon pooler with
  `sslmode=verify-full`, and a Vercel WAF rate limit protects order and guest session creation.
- KZT money model, versioned Prisma migrations, repeatable seed scripts.
- CI on every push and pull request: lint, type checks, migrations on a clean database, unit, API e2e and browser e2e
  tests, builds.

**Next**

- Test online payment (stage 8), see "Planned" below and "Requirements for the payment stage" in
  [`docs/orders-architecture.md`](docs/orders-architecture.md).

**Known limitations**

- The shop is a demo: placed orders are stored as test orders and nobody prepares or delivers them; the checkout and
  the order page say so. Test orders are kept for 30 days and deleted manually (see
  [Demo orders and personal data](#demo-orders-and-personal-data)).
- The promo-code field is shown but inactive, and "pay by card on the website" is not offered yet.
- The pickup address and opening hours are not configured yet (the order page says "Самовывоз из ресторана").
- Next.js image optimization is temporarily disabled (`images.unoptimized`), because `/_next/image` does not work under
  Vercel Services Beta yet; images are served as-is.

**Planned** (in this order)

1. Test online payment through the Halyk ePay sandbox: the bank's payment page, payment confirmed on the server through
   the bank's status API, payment status separate from the order status.
2. Customer registration and sign-in, with guest checkout still available; an account with order history, including
   linking earlier guest orders.
3. Admin panel: products and availability, orders and statuses, users, role-based access.
4. Final testing and polish.

## Running locally

Requirements: Node.js 24, pnpm 12 (pinned via `packageManager`, enable with Corepack), Docker (for PostgreSQL).

```bash
pnpm install
```

Copy the env examples (no secrets are committed):

- root `.env.example` → `.env` (database; API: `WEB_ORIGINS` — the frontend origin allowed to send mutating
  requests, `API_PREFIX=/api`);
- `apps/web/.env.example` → `apps/web/.env.local` (`API_URL` — the API address for server requests and the `/api`
  rewrite, `API_PREFIX=/api`). Nothing API-related is baked into the client bundle: the browser uses the relative
  `/api`.

Start PostgreSQL, apply migrations, seed the catalog and run both apps:

```bash
pnpm db:up                          # PostgreSQL in Docker
pnpm --filter api db:deploy         # apply Prisma migrations
pnpm --filter api db:seed           # 8 base products and categories
pnpm dev                            # web on :3000, api on :3001
```

Other commands:

```bash
pnpm dev:web                        # frontend only
pnpm dev:api                        # backend only
pnpm --filter api db:seed:demo      # add 40 demo products (ids start with `demo-`) to try pagination
pnpm --filter api db:clean:demo     # remove only the demo products
```

### Checks

The same checks run in GitHub Actions on every push and pull request
([`.github/workflows/ci.yml`](.github/workflows/ci.yml)), each job with its own PostgreSQL container: migrations are
applied to a clean database and checked against `schema.prisma` before the tests.

```bash
pnpm --filter web lint && pnpm --filter web typecheck && pnpm --filter web test
pnpm --filter api lint && pnpm --filter api typecheck && pnpm --filter api test
pnpm --filter api test:e2e          # needs the local PostgreSQL; uses a separate `*_test` database
pnpm --filter web build && pnpm --filter api build
```

Browser end-to-end tests (Playwright) build and start the real apps on ports 3000/3001, so stop `pnpm dev` first:

```bash
pnpm --filter web exec playwright install chromium   # once: the browser for Playwright
pnpm --filter web e2e                                # needs the local PostgreSQL (pnpm db:up)
```

They use their own database `<DATABASE_URL name>_e2e_test` (created, migrated and seeded before the run; orders and
sessions are removed after it), never the working database. `E2E_ALL_BROWSERS=1` also runs the smoke scenario in
Firefox and WebKit (install them with `playwright install firefox webkit`).

## Data and currency

Prices in the seed data are whole tenge and are stored in minor units (`priceMinorUnits`, 4 500 ₸ = `450000`). Seed
scripts are idempotent (upserts) and never run automatically on deployment. The database safeguards (CHECK
constraints) are described in `apps/api/prisma/schema.prisma`.

## Demo orders and personal data

Orders contain a name, a phone number and, for courier delivery, an address. A note under the checkout button says
that the project is a demo and orders are not fulfilled. The retention period is 30 days, and the owner deletes older
orders manually: there is no schedule, so an order may stay longer than 30 days until the next cleanup.

```bash
pnpm --filter api db:purge:orders            # preview: counts only, nothing is changed
pnpm --filter api db:purge:orders --apply    # delete unpaid orders older than 30 days and expired empty guest sessions
```

`--older-than-days=N` changes the limit. Only orders without money involved are deleted (payment on delivery, payment
status `UNPAID`), so paid and online-payment orders are never removed by it. The command prints only the database host
and name and the counts. Details:
[`docs/orders-architecture.md`](docs/orders-architecture.md), "Personal data and demo orders".

## Deployment (Vercel Services)

The site is **one Vercel project with two services** (see [`vercel.json`](vercel.json)): `web` (`apps/web`, Next.js)
and `api` (`apps/api`, NestJS), sharing one public domain. Vercel Services does not strip the `/api` prefix, so on
Vercel the API serves its routes under `/api` (`API_PREFIX=/api`). Locally it uses the same prefix
(`http://localhost:3001/api/products`) and the browser reaches it through the Next.js rewrite, so the public paths
match.

Notes from running NestJS on Vercel Services:

- `apps/api/src/main.ts` must not `await` the app bootstrap at the top level: on Vercel Services `app.listen()` never
  resolves, so a top-level `await` would stop the function from ever serving requests.
- The `api` service builds with `pnpm build` (`prisma generate` + `nest build`) and sets `outputDirectory: "."`,
  a workaround for an ESM packaging issue in Vercel Services Beta
  ([vercel/vercel#17651](https://github.com/vercel/vercel/issues/17651)).

**Environment variables** (Vercel project settings, Production and Preview)

| Variable | Value | Used by |
| --- | --- | --- |
| `DATABASE_URL` | Neon connection string, *pooled* host, `sslmode=verify-full` (see [`docs/orders-architecture.md`](docs/orders-architecture.md), "Connection strings") | `api`; also needed at build time for `prisma generate` |
| `API_PREFIX` | `/api` | `api` (route prefix) and `web` (server requests) |
| `ENABLE_EXPERIMENTAL_COREPACK` | `1` | build (uses the pinned `pnpm@12.11.2`) |

`NEXT_PUBLIC_API_URL` is no longer read: browser code always uses the relative `/api`, because the guest session
cookie is bound to `Path=/api` and another address would silently break it. The variable can be removed from the
project settings.

`API_URL` is provided by the **Service Binding** declared in `vercel.json` (do not set it by hand). It exists only at
runtime, so product pages that cannot be pre-rendered at build time are rendered on the first request and then cached.
`WEB_ORIGINS` and `POSTGRES_*` are not needed on Vercel. Real connection strings live only in Vercel settings and in a
local `.env`; they are never committed.

**Database (Neon).** Migrations and seeds are run manually by the owner, never as part of a deployment. For Production
the order of steps (backup branch, checks, migration before the code, redeploy check, merge) and the PowerShell commands
with the Neon CLI are in "Migration rollout runbook" in [`docs/orders-architecture.md`](docs/orders-architecture.md):

```bash
DATABASE_URL=<direct, non-pooled url> pnpm --filter api db:deploy   # migrations
DATABASE_URL=<direct, non-pooled url> pnpm --filter api db:seed     # base catalog (upsert)
DATABASE_URL=<direct, non-pooled url> pnpm --filter api db:seed:demo   # optional: 40 demo products
```

**After a deploy**, check the API and then the site (replace `<domain>`):

```bash
curl https://<domain>/api/categories
curl "https://<domain>/api/products?limit=2"
```

Then open `/`, `/catalog` ("Show more"), a product page, the cart and `/checkout`. Preview deployments use the same settings: the
browser calls `/api` on the preview's own domain and the server reaches that preview's API through the binding.

## Development workflow

Claude Code is used selectively to speed up routine implementation, refactoring and debugging work, for example
tracing the Vercel Services startup issue through build output and runtime logs.

I remain responsible for the engineering decisions and the final result: I define the task and constraints, review
generated diffs and source code, verify that changes fit the existing architecture, run tests, lint and build checks,
test the UI and behaviour manually, and iterate when needed. Project rules for the assistant live in
[`CLAUDE.md`](CLAUDE.md).

AI assistance is treated as a productivity tool rather than a substitute for understanding, review or ownership of
the codebase.
