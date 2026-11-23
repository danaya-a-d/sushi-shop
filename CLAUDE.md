# Sushi Shop — Claude Code Instructions

## Project overview

A full-featured small online sushi shop, built as a portfolio project.

**This is not an MVP or a simplified demo.** Architecture and implementation quality must match real production
practice, while the scale stays small: no microservices, Redis, queues, complex abstractions or extra infrastructure
just to showcase technologies.

## Project principles

- Reliable, secure and maintainable architecture.
- Correct business logic, error handling and edge cases (invalid input, concurrent requests, price changes,
  lost responses, unavailable services).
- Clear separation of responsibilities between frontend, backend and database. The backend is the single source of
  truth for prices, delivery fees, totals, statuses and access rights; client-provided prices, totals and statuses are
  never trusted.
- Room for further growth without painful rewrites of existing modules.
- No temporary "MVP shortcuts" where a proper solution is feasible now. Do not propose simplified solutions just
  because this is a portfolio project.
- Minimal accidental complexity: no premature abstractions, layers or interfaces created only for their own sake,
  and no implementing future-stage features ahead of time.
- Delivery in small, logically complete and verifiable stages, backend first where both are involved.
- Every stage covers not only the happy path but also failure scenarios, with unit and integration/e2e tests.

## Planned development

Not implemented yet, but the current architecture must stay compatible with:

- customer registration and sign-in, while guest checkout keeps working;
- a customer account with profile and order history, including safe linking of earlier guest orders (never by
  matching name, phone or email alone);
- roles CUSTOMER and ADMIN with access control enforced on the backend;
- an admin panel sized for a small shop: order and status management, catalog and availability management;
- test online payment with server-side payment confirmation; order status and payment status are managed separately.

Do not build these ahead of time; only avoid decisions that would block them.

## Technology stack

- Monorepo: pnpm workspaces
- Frontend: Next.js 16, React 19, TypeScript, App Router, Tailwind CSS v4
- Backend: NestJS 12, TypeScript (ESM)
- Database: PostgreSQL with Prisma 7 (Docker locally, Neon in production)
- Deployment: Vercel Services (web + api in one project and domain)
- Package manager: pnpm

## Repository structure

- `apps/web` — frontend
- `apps/api` — backend
- `packages` — shared packages, only when needed

## Frontend routes

- `/` — homepage
- `/catalog` — product catalog
- `/about` — about page (part of the current frontend implementation)
- `/products/[slug]` — individual product page
- `/checkout` — checkout
- `/order/result` — order result

Do not introduce additional pages without discussing them first.

The cart is implemented as a CartDrawer (native `<dialog>`, opened from the Header; the URL does not change), not as a separate route. `/checkout` remains a separate route. Opening product pages in a modal is postponed.

## Architecture guidelines

- Follow Next.js App Router conventions.
- Prefer Server Components by default.
- Use Client Components only when client-side interactivity is required.
- Use strict TypeScript typing.
- Avoid `any` unless explicitly justified.
- Keep components small, reusable and focused.
- Avoid unnecessary abstractions, dependencies and premature optimization.
- Keep business logic separate from presentation components.
- Use semantic HTML and accessible interactive elements.
- Support responsive layouts.
- Respect existing ESLint and TypeScript configurations.

## Development workflow

- Inspect relevant files before making changes.
- Explain significant architectural decisions.
- Prefer small, focused changes.
- Do not modify unrelated files.
- Do not install new dependencies without approval.
- Do not change package manager versions or project configuration without approval.
- Do not run destructive commands.
- Do not create Git commits unless explicitly requested.
- Run relevant checks after implementing changes.
- Report modified files, checks performed and remaining limitations.

## Data, security and infrastructure

- Validate all input on the server. Money is stored and transferred as integers in minor units.
- Protect customers' personal data: do not log it, and never expose it without a server-side access check.
- API responses must not leak internal errors, stack traces or database details.
- Never print or commit secrets, connection strings or the contents of `.vercel/.env.*`.
- Do not run migrations, seeds or other data changes against the production Neon database without separate approval.
  Integration tests and migration checks use an isolated test database.
- Do not change Vercel production settings, environment variables or secrets, and do not deploy, push or open PRs
  without explicit permission.
- Do not disable tests or checks.

## Frontend implementation

The UI follows an existing design reference.

- Preserve the visual direction of the reference.
- Do not invent a new design system without approval.
- Extract reusable components where appropriate.
- Treat missing design screens as opportunities to extend the established visual language consistently.

## Current scope

Implemented: homepage, catalog, product detail, about page, cart (CartDrawer) with price re-validation against the
API, checkout form (client-side validation; order submission not connected yet).

Next: server-side orders (creation, guest access, idempotency), the complete checkout flow with the order result
page, then the features listed in "Planned development".

## Communication

- Communicate with the developer in Russian.
- Keep code identifiers and technical naming conventions in English.
- Ask for clarification when requirements are ambiguous.
- Present a brief implementation plan before substantial changes.
- Wait for approval before implementing large changes.