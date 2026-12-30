# T-Shirt Store API

**Who this API is for.** Anonymous visitors browse T-shirts. Clients like,
buy and pay for them, and track their orders. Managers run the catalogue,
stock and shipping, and send Payment Links. See the
[Product section in CLAUDE.md](CLAUDE.md#product) for the flows and rules.

A NestJS API for a T-shirt store. It implements all 36 operations in
[`api/openapi.yaml`](api/openapi.yaml), including authentication, catalog,
carts, orders, Stripe payments, signed webhooks, and low-stock email jobs.

[Open the contract in Swagger Editor](https://editor.swagger.io/?url=https%3A%2F%2Fraw.githubusercontent.com%2FAlejandroq12%2Ftshirt-store-api%2Fdev%2Fapi%2Fopenapi.yaml).

## Scope

The API has three user modes:

| Caller    | Main actions                                                                     |
| --------- | -------------------------------------------------------------------------------- |
| Anonymous | Read active products and visible SKUs                                            |
| Client    | Manage likes, their cart, their orders, order history, and Payment Intents       |
| Manager   | Manage products, SKUs, images, all orders, Payment Links, and payments in review |

Main features:

- Access and refresh JWTs backed by revocable database sessions
- Argon2id passwords and password reset by email
- Product lifecycle, variants, S3 images, likes, and current-price carts
- Order snapshots, history, and status tracking
- Stripe Payment Intents, Payment Links, and signed webhooks
- Ordered stock locks and BullMQ email jobs with scheduled recovery
- Strict validation, Problem Details errors, CASL permissions, and safe logs

The API does not include category management, manager sign-up, `GET /skus`,
partial refunds, `/docs`, or admin pages. It refunds a payment that can never
become an order and a paid order its client cancels, always in full. The seed
creates categories and the first manager. Product details include their SKUs.

## Stack

- Node.js 22+, TypeScript, NestJS 11, OpenAPI 3.1, Redocly, and oasdiff
- PostgreSQL with Prisma 6; JWT sessions, Argon2id, and CASL
- Stripe, AWS S3, Nodemailer, BullMQ, and Redis
- Jest, Supertest, GitHub Actions, and Heroku

## Architecture

![T-Shirt Store API architecture](docs/apiv2.drawio.png)

The app is a modular monolith. One NestJS process contains the HTTP API,
domain services, Prisma Client, BullMQ producers, and BullMQ processors.
PostgreSQL, Redis, Stripe, S3, and SMTP are external services.

BullMQ is code inside NestJS. Redis stores its jobs, retries, and schedules.
Redis does not store orders, stock, or users. PostgreSQL is the source of truth
and also stores pending webhook events and email work.

The current Heroku app has no separate worker process. Its one web dyno handles
HTTP and background jobs. This is simple for the current size. A separate
worker entry point would allow independent scaling later.

See [`docs/architecture.md`](docs/architecture.md) for the Mermaid source,
queue choice, deployment shape, and monitoring plan.

## Project structure

```text
api/openapi.yaml       HTTP contract
docs/                  architecture, data lifecycle, and database design
prisma/                schema, migrations, constraints, and seed
src/main.ts            only process entry point
src/bootstrap.ts       shared HTTP setup
src/app.module.ts      module composition
src/auth/              login, JWTs, sessions, and password flows
src/products/          product reads and manager writes
src/skus/              product variants
src/images/            S3 image upload and assignments
src/cart/              client cart
src/orders/            snapshots, history, and status changes
src/payments/          Payment Links, Payment Intents, and the Stripe webhook
src/payment-reviews/   the payments a manager settles or tries again
src/notifications/     stock-cycle/, queue/ for what every queue shares, and
                       manager-mail/ for the emails to every manager;
                       one folder per queue: delivery/, payment-link-sync/,
                       payment-refund/, refund-email/, review-alert/,
                       cancellation-alert/, password-changed/,
                       reconciliation/
src/health/            health check for an uptime monitor
src/authorization/     CASL permissions
src/security/          rate limits by address or by user
src/common/            validation and Problem Details errors
src/config,logging/    validated configuration and safe logs
src/prisma,mail,storage/ database, SMTP, and S3 adapters
test/                  end-to-end tests and fixtures
```

Each feature slice has the same shape: the module with its CASL registrar, the
controllers and the DTO at the root, services in `services/`, response
interfaces in `types/`; `auth` and `health` have no registrar, and `auth` also
keeps `guards/` and `decorators/`. Controllers handle HTTP. DTOs validate input. Services hold
business rules and transactions. Guards handle authentication and permissions.
Feature modules register their CASL rules. Services use Prisma directly, so
there is no extra repository layer that only repeats Prisma calls.

## Request flow

For `POST /v1/orders`, the path is: Heroku Router, NestJS request setup, JWT
and session guard, CASL guard, controller, `OrdersService`, Prisma transaction,
PostgreSQL constraints, then the HTTP response.

[`src/bootstrap.ts`](src/bootstrap.ts) adds `/v1`, Helmet, CORS, proxy trust,
strict 422 validation, and the global error filter. E2E tests use this same
setup.

## Security and background work

Authentication uses access and refresh JWTs plus a `sessions` row. Logout
revokes one session. Password change or reset revokes all sessions for that
user. Every route needs JWT by default unless it uses `@Public()` or
`@OptionalAuth()`.

Pino logs JSON in deployed environments. It returns an `X-Request-Id` and hides
authorization headers, cookies, passwords, tokens, Stripe signatures,
`clientSecret`, card fields, and known environment secrets. Server errors do
not return internal detail.

The Stripe webhook verifies `Stripe-Signature` against the raw request body.
It stores the event before business changes. A repeated event ID does not apply
stock twice. A payment is applied only in `STORE_CURRENCY`, and a Payment
Intent only for the order's frozen total; otherwise the order stays `pending`
and the event keeps the reason.

Successful payment locks Products first and SKUs in ascending ID order. Order,
stock, cart reconciliation, low-stock outbox, and webhook state commit in one
transaction.

Low stock means total Product stock crosses from above 3 to 3 or less. The
worker emails clients who liked the Product and have not kept a paid purchase
of it. The email includes a Product image. Right before sending, the worker
checks that audience and the stock again and drops the email when they no
longer hold; an SMTP server that refuses the recipient for good (a 5xx answer
to `RCPT TO`) also drops it. BullMQ retries other failures five times with
exponential backoff. A scan runs every 30 seconds to recover pending work; it
restarts a job that used up its attempts no sooner than five minutes after it
failed. Failed jobs stay in Redis for at most seven days and 1,000 per queue,
and each one is logged with its id, attempts and error class.

## Production & Reliability

Production is one Heroku app, `t-shirt-api`, with one Basic web dyno. This is a
practice project and the earlier setup cost too much for it, so the deployment
keeps only what the API needs to run.

- **Migration safety:** Prisma migrations run in Heroku Release Phase before deployment.
- **Backups:** Heroku Postgres `essential-0` has a daily backup schedule.
- **Disaster recovery tested:** On 2026-09-09 a production backup was restored and verified in the staging app that existed then.
- **Shared infrastructure:** PostgreSQL as durable state and Heroku Redis `mini` for BullMQ background processing.
- **Monitoring:** Heroku application metrics in the dashboard. A Basic dyno keeps 24 hours of them at 10-minute resolution and cannot use Heroku threshold alerts.
- **Time limits:** Heroku's router answers 503 after 30 s, so every outbound wait ends sooner. Stripe calls time out at 10 s with one retry, SMTP at 5 s to connect, 5 s for the greeting and 10 s idle, S3 at 3 s to connect and 8 s idle over two attempts, PostgreSQL cancels a query after 10 s, and a BullMQ enqueue is abandoned after 2 s, leaving the stored row for the 30 s reconciliation scan. Idle HTTP connections stay open 95 s, longer than the router's 90 s.

To cut cost, the deployment gave up a second web dyno, Heroku Preboot, the
staging app with its own PostgreSQL and Redis, and the pipeline that promoted
staging to production. Basic dynos do not support Preboot, so a deploy or
restart has a short gap in service.

The CI workflow verifies code and contains no deployment step. A revision
reaches production only when it is pushed to the app's Heroku Git remote;
nothing deploys from GitHub automatically. The web dyno also runs the BullMQ
processors, so HTTP and background jobs share it.

The Heroku process types are:

```procfile
release: npx prisma migrate deploy
web: node dist/main.js
```

Production is at <https://t-shirt-api-2e742ec1e3f1.herokuapp.com/v1>. There is
no `/` route. Use `/products?limit=20&offset=0` to check it. Production email
uses Mailtrap with the verified `quezadajulio.com` domain.

### Payments in review

Some paid events cannot be settled without a person: the reasons are listed in
[`docs/data-lifecycle.md`](docs/data-lifecycle.md#payments-that-need-a-person).
Each one writes a single error line, `Stripe payment needs review` or `Payment
refund needs review`, sends one email to every manager, and is not retried
again. The email carries the reason, the Stripe event, the order and the id of
the review. A manager works through them with four calls, all with a manager's
access token:

```bash
API=https://t-shirt-api-2e742ec1e3f1.herokuapp.com/v1/payment-reviews
AUTH="Authorization: Bearer $MANAGER_TOKEN"

# The ones that wait for a person, newest first
curl -H "$AUTH" "$API?status=open&limit=20&offset=0"

# One of them, by the id in the email
curl -H "$AUTH" "$API/$ID"

# Try it again, after fixing the cause: for example, the buyer signed up with
# the checkout email
curl -X POST -H "$AUTH" "$API/$ID/retry"

# Or settle it, when it was solved outside this API
curl -X PATCH -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"note":"Refunded by hand in Stripe"}' "$API/$ID"
```

- A retry answers 202 and works after the response. If the cause is still there,
  the payment goes back to review and the managers get another email.
- A retry answers 409 when Stripe already returned money of that payment, or when
  its refund was accepted and failed later. Pay the buyer another way and settle
  the review with a note.
- A payment whose dispute the store lost is not a refund for Stripe, so a retry
  does not refuse it. Settle it instead.
- Settling moves no money and is final.
- Repeating a failed refund within 24 hours returns the same failed refund,
  because Stripe keeps the idempotency key that long. Stripe asks for that money
  to be returned another way.
- With a restricted Stripe key, a retry needs permission to read Payment Intents
  and charges. Without it, every retry of a payment answers 502.

### Cancelled orders with no refund

The API refunds a paid order when its client cancels it. Orders cancelled before
that change were not refunded, and nothing refunds them now: their money went
back by hand or did not go back. This also lists an order whose cancellation
logged `cancelled order has no stored payment to refund`:

```sql
SELECT o.id, o.cancelled_at, o.total_amount, o.stripe_payment_intent_id,
       o.stripe_checkout_session_id
FROM orders o
WHERE o.status = 'CANCELLED'
  AND o.paid_at IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM stripe_webhook_events e
    WHERE e.order_id = o.id
      AND e.refund_payment_intent_id IS NOT NULL
  )
ORDER BY o.cancelled_at;
```

Look each one up in Stripe by its Payment Intent or its Checkout Session, and
refund it there if the money is still in the account.

## Local setup

Requirements: Node.js 22 or newer and Docker with Compose.

For a first setup only:

```bash
cp .env.example .env
cp .env.test.example .env.test
cp .env.seed.example .env.seed
```

Review the copied values, then run:

```bash
npm ci
docker compose up -d
npm run db:migrate
npm run db:seed
npm run start:dev
```

The API is at `http://localhost:3000/v1`. Mailpit is at
`http://localhost:8025`. Stop services with `docker compose down`.

The seed creates inactive Products because activation needs a primary fallback
image. Log in as the seeded manager, upload an image, then PATCH the Product to
`active` before testing it as an anonymous user or client.

If the host PostgreSQL port changes, update `POSTGRES_PORT` and the port inside
both `DATABASE_URL` values. Never point `.env.test` at a non-test database.

Real Stripe test keys are needed for payment calls. Configure Stripe to send
`payment_intent.succeeded` and `checkout.session.completed` to
`/v1/webhooks/stripe`. The Stripe CLI can forward local events and provide its
signing secret. Real S3 configuration is needed only for image upload.

If npm ignores install scripts, run `npm run db:generate`; run `npx husky` to
install the optional Git hook.

## Environment variables

Use `.env.example` for the API, `.env.test.example` for E2E, and
`.env.seed.example` for the seed manager.

Main groups are `DATABASE_URL`, `REDIS_URL`, JWT secrets and TTLs, password
settings, `STORE_CURRENCY`, SMTP, Stripe, S3, CORS, and `TRUST_PROXY`.
Configuration is validated at startup. In production, published placeholder
secrets are rejected.

AWS credentials are optional because the AWS SDK uses its default provider
chain. `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_SESSION_TOKEN`
are one supported source. Validation checks value shape, not provider access.

## Database and seed

Prisma creates 18 models and 27 foreign keys. SQL migrations add 22 CHECK
constraints, 15 partial indexes, and one trigger that blocks hard deletion of
Products. Key rules include non-negative stock, correct line totals, one pending
order per client, and one low-stock email per client, Product, and cycle.

Commands:

```bash
npm run db:migrate         # create or apply a development migration
npm run db:migrate:deploy  # apply committed migrations
npm run db:migrate:test    # apply migrations using .env.test
npm run db:seed            # manager, 10 categories, 15 Products, 37 SKUs
npm run db:studio          # inspect local data
```

Do not edit an applied migration. Add a new one and keep `schema.prisma`, SQL,
DBML, and lifecycle docs aligned. Prisma manages a connection pool per process.
This repo does not set a fixed pool size. The seed's manager password is
loaded only by the seed process. Rerunning the seed creates only what is
missing. It keeps each existing SKU's price and stock, finds a seeded product
through its SKU codes even after a rename, and resets only the category names
and, when `SEED_MANAGER_PASSWORD` no longer matches, the manager's password,
revoking every session the manager holds.

## Tests

Start PostgreSQL and Redis before E2E tests:

```bash
docker compose up -d postgres redis
npm run lint
npm run format:check
npm run typecheck
npm run lint:api
npm run build
npm run test:ci -- --runInBand
npm run test:e2e
```

`test:e2e` applies test migrations first. `truncateAll` refuses to clear a
database whose name does not end in `_test`.

E2E uses real NestJS, PostgreSQL, Redis, and BullMQ. Stripe, S3, and SMTP use
controlled fakes. Checkout tests also enqueue a real reconciliation job and
wait for the registered worker without calling it directly.

GitHub Actions runs the same checks with PostgreSQL 17 and Redis 8. Pull
requests also run oasdiff to reject breaking OpenAPI changes. No Postman
collection is committed. Import `api/openapi.yaml` into Postman or use Swagger
Editor.

## Main design choices

- OpenAPI defines routes, schemas, and status codes.
- A modular monolith keeps deployment and transactions simple.
- PostgreSQL constraints and locks protect important rules.
- Carts do not reserve stock. Payment checks it again under locks.
- Orders freeze purchase data. Pending jobs are stored before processing.
- BullMQ processors share the web dyno in the current deployment.
- Money stays as decimal strings; invalid input returns Problem Details with 422.

## Known limits

- Cancelling a pending Order cancels its Stripe Payment Intent after the
  cancellation commits. If that call fails, it is logged and the intent stays
  open; a late payment of that intent is refunded in full by the webhook.
- Cancelling a paid or processing Order restores stock and refunds the whole
  payment, as described below. There are no partial refunds. Orders
  cancelled before this existed are listed by
  [a query](#cancelled-orders-with-no-refund).
- When the cancelled Order was `processing`, every manager gets one email that
  says not to ship it. A parcel already handed to the carrier is not stopped,
  and when no manager can be reached only an error line in the log is left.
- A payment that can never become an order — stock insufficient, a product
  inactive or retired, or an Order already cancelled — is refunded in full
  automatically, and a pending Order is cancelled. The refund is sent after the
  webhook commits, by a retried job, under one idempotency key per Payment
  Intent; the reconciliation scan re-enqueues any refund not finished. A Stripe
  outage delays the refund, it never drops it. The Order shows `cancelled`,
  and the buyer gets one email once Stripe confirms the refund.
- The refund email goes out when Stripe accepts the refund, which it can still
  report as `pending`. If that refund fails days later, the managers are told
  and the buyer is not. An address the SMTP server refuses for good is not tried
  again.
- When Stripe answers `charge_already_refunded`, for example after its
  idempotency key expired, the refund is stored as finished without a Stripe
  refund id.
- A payment the system cannot settle, such as one with another amount or a
  Payment Link buyer with no account after 24 hours, is not refunded
  automatically. A refund that Stripe refuses, such as one of a disputed
  payment, is not repeated either. It waits in review for a person, and the
  managers get one email about it. When there are no managers, or the SMTP
  server refuses all of them for good, only an error line in the log is left. See
  [Payments in review](#payments-in-review).
- A refund can fail at Stripe days after it was accepted. The contract accepts
  two event types and `refund.failed` is not one of them, so the API asks Stripe
  about each refund once a day for 46 days, and the managers learn of a failure
  up to a day late. A failure after those 46 days, or of a refund stored without
  its Stripe id, is not noticed.
- A succeeded Payment Intent that matches no local order — in practice the one
  Stripe emits alongside a Checkout Session — is marked processed, with the
  reason recorded. The scan pages through all pending rows, so events that keep
  failing do not hold back newer ones.
- A Stripe Payment Link whose local insert fails is deactivated before the
  error is returned. If the deactivation also fails, it is logged and the link
  stays active at Stripe with no local row.
- A Payment Link that must stop selling is turned off at Stripe in the
  background, right after a change of price, stock or status, or by the 30 s
  scan when a sale took the last units. Until then it can still be paid; the
  webhook rechecks the product and the stock and refunds a sale it cannot serve.
  A Stripe outage extends the window until a sync succeeds.
- A Payment Link created before its price was stored keeps selling when the SKU's
  price changes, and its total is recorded as Stripe charged it. `unitPrice` is
  null in `GET /v1/payment-links`; a manager can switch it off and create
  another.
- Money conversion supports only currencies with two decimal places. The boot
  refuses a `STORE_CURRENCY` with zero or three, such as JPY or KWD.
- Payment Link buyers are matched to a CLIENT by checkout email.
- Delivery of the stock, refund, review and cancellation emails is at least
  once, so a crash can cause a duplicate.
- The five-minute spacing relies on the failed job still being in Redis. With
  more than 1,000 failed jobs in one queue, the oldest are trimmed and the next
  30 s scan adds them again at once.
- Heroku Redis TLS is encrypted but does not verify the certificate chain.
- Sign-in accepts 10 attempts per IP address every 15 minutes, successful ones
  included; `LOGIN_RATE_LIMIT` and `LOGIN_RATE_TTL_SECONDS` change it. People
  behind one address share that quota, and an attacker who spreads attempts
  over many addresses is not stopped, because no limit follows the account:
  one would let anybody lock a user out.
- Rate limits are stored in the memory of the web dyno, so a restart clears
  them and a second dyno would keep its own.
- Sign-up accepts 10 requests per IP address an hour, so a school or an office
  behind one address can run out; `SIGN_UP_RATE_LIMIT` raises it. Change-password
  accepts 5 per user every 15 minutes, payments 30 and uploads 60, each with its
  own pair of variables. The two password-reset operations accept 5 per IP
  address every 15 minutes. No other operation has a limit.
- Passwords are hashed two at a time and up to 100 requests wait for their turn;
  the next one answers 429. The wait is per process, so a second dyno would add
  its own two.
- The password-changed email is a queued job with five attempts. When Redis is
  not connected, or does not take the job within 2 s, it is sent once from
  memory, and a failed send is logged by its SMTP code and lost. Only a
  connection that is lost while the job is being added can still send the
  email a second time.
- The reset email carries the token, so it never enters Redis. It is sent
  once from memory, without a retry; a restart waits for it, but a crash or a
  failed send loses it, and the client asks for another.
- A page holds at most 100 records. A larger `limit` is not an error: the
  answer has up to 100 records and `pagination.limit` says 100, so a client
  that needs more moves `offset`. A `limit` or `offset` above 9007199254740991
  (2^53 − 1) is rejected with 422, because no JavaScript number holds it
  exactly.
- `GET /v1/me/orders` reads its `from` and `to` bounds to the millisecond,
  as a JavaScript `Date` holds them, while `createdAt` is stored to the
  microsecond. An order created in the last fraction of a millisecond before
  an inclusive `to`, such as `23:59:59.9995` against `23:59:59.999999Z`, is
  left out.
- `GET /v1/me/cart` can still show a `lineTotal` or `subtotalAmount` above
  `99999999.99`, outside the contract's amount pattern. Adding or updating an
  item bounds only that line at that moment; the subtotal of several lines, or
  a line after a price rise, is not bounded. Such a cart cannot become an
  order: `POST /v1/orders` answers 409 with the generic `about:blank` problem,
  because the operation's 409 declares only `empty-cart` and
  `pending-order-exists`.
- File upload checks the declared MIME type, the size, and that the leading
  bytes carry the declared type's signature. The image is not decoded, so a
  file with a valid header and a corrupt body is stored, and there is no
  malware scan.
- On SIGTERM, Nest runs each provider's destroy hook before it stops the HTTP
  server, so a request still in flight during a restart can lose its S3 client
  and answer 500. Nothing commits half-way: transactions roll back and pending
  events and notifications are recovered by the scan.
- A shutdown that has not finished 25 s after SIGTERM ends with exit code 1 and
  one line in the log, before Heroku kills the process at 30 s. It happens when
  Redis is down, because the queues wait for it to close. The work cut short is
  recovered as above, except a password email still being sent from memory.
- `GET /v1/health` answers 200 while PostgreSQL answers within 2 s and 503
  otherwise. It does not check Redis, Stripe, S3 or SMTP, and nothing calls it
  until an uptime monitor is pointed at it.
- There is no tracing. Heroku threshold alerts are not available on Basic
  dynos; metrics are in the Heroku dashboard.
- `npm audit` is not clean. On 2026-12-25 production dependencies have 4 high
  advisories, all in the Prisma CLI that runs migrations (`prisma`,
  `@prisma/config`, `deepmerge-ts`, `effect`), fixed only in Prisma 8, and 3
  moderate ones in BullMQ (`bullmq`, `cron-parser`, `semver`), fixed only in
  BullMQ 6. The `cron-parser` one needs a cron expression, and the only schedule
  here is an interval. Dev dependencies add 19 moderate and 1 low, most of them
  from `glob` and `minimatch` under Jest and `@nestjs/cli`. The major versions
  need their own migration and testing.
- Text fields that reach PostgreSQL refuse a NUL character or an unpaired
  surrogate with 422: names, emails, product text, the category filter and
  SKU code, size and color. PostgreSQL text cannot hold either, and the
  contract's string schemas do not state the rule. A sign-up email is also
  measured after lowercasing, because that is the form the column stores.
- Errors raised while parsing a request keep their HTTP status, which most
  operations do not declare: malformed JSON or multipart and a bad
  percent-encoding in a path answer 400, a JSON body over 100 kB answers 413,
  and an unsupported charset answers 415.
- The webhook handles only the contract's two event types,
  `checkout.session.completed` and `payment_intent.succeeded`. A correctly
  signed event of any other type answers 400, which Stripe retries, so the
  Stripe endpoint must subscribe to those two only. Payment Links accept cards
  only, because a delayed method would complete the session unpaid and confirm
  it through `checkout.session.async_payment_succeeded`, which answers 400.
- A client cannot unlike a product while it is inactive: `setProductLiked`
  answers 404 for a product the caller cannot see, in either direction. The
  like stays, so if the product returns to active and runs low the client is
  in the low-stock audience.
- `stockQuantity` on `PATCH /v1/skus/{skuId}` replaces the stock. Send
  `expectedStockQuantity` with it, or a sale stored after the count is erased.
  The field is optional, so callers that do not send it keep working.
- The application writes every stock change with its reason, but the database
  does not refuse an `UPDATE` made by hand. This query returns the SKUs whose
  stock is not the sum of their history. It should return none; a sale made by
  the previous version while the deploy that adds the table runs would appear:

  ```sql
  SELECT s.id, s.sku_code, s.stock_quantity,
         COALESCE(SUM(m.quantity), 0) AS recorded
  FROM product_skus s
  LEFT JOIN stock_movements m ON m.sku_id = s.id
  GROUP BY s.id
  HAVING s.stock_quantity <> COALESCE(SUM(m.quantity), 0);
  ```

- `statusHistory` of an order older than the feature lacks `processing` and
  `shipped`, because the store never kept those dates. Its `pending`, `paid` and
  `cancelled` come from the dates of the order. An order moved by the previous
  version while the deploy that adds the history runs lacks that step.
- A cart's `updatedAt` is the cart row's own timestamp. Adding, changing, or
  removing an item writes only `cart_items`, so it does not move; the contract
  does not say what the field tracks.

## Agent foundation

The AI-assisted workflow is versioned in [`CLAUDE.md`](CLAUDE.md),
[`.claude/`](.claude), [`mcp/`](mcp), and
[`docs/agentic-workflow.md`](docs/agentic-workflow.md).

Hooks block agents from reading real environment files or writing Git history.
The repository owner reviews the diff, runs checks, and authors commits.

See also [`docs/architecture.md`](docs/architecture.md),
[`docs/data-lifecycle.md`](docs/data-lifecycle.md),
[`docs/implementation-notes.md`](docs/implementation-notes.md), and
[`docs/db.dbml`](docs/db.dbml).

## Reorganising a folder

A folder fails the structure rule when it has more than 10 files and more than
3 name stems at once. A feature slice keeps one shape: the module with its CASL
registrar, the controllers and the DTO at the root, services in `services/`,
response interfaces in `types/`; `auth` and `health` have no
registrar, and `auth` also keeps
`guards/` and `decorators/`.

1. `/structure-audit <name>`: diagnosis and proposal; changes nothing. Use a
   new label per reorganisation so earlier evidence stays as it was.
2. Point the check at that report: the default in
   `.claude/skills/structure-check/scripts/run.sh` and `proposal.sh`.
3. `/structure-check <name>-before`: baseline; the proposal is red, the gate
   green.
4. Move one folder with `git mv` and fix its imports. If you depart from the
   proposal, add one line to the audit's `deviations` block.
5. `/structure-check`: the gate must pass; the proposal turns green with the
   last move. Commit.
6. Repeat steps 4–5 for each folder.
7. Update the layout trees in `README.md` and `CLAUDE.md`.
8. `/structure-check <name>-after`: final verdict.
9. `npm run test:e2e`: append its tail to the evidence file.
10. Update the write-up and open the PR.

Example move:

```bash
mkdir -p src/products/services
git mv src/products/products.service.ts src/products/services/products.service.ts
```
