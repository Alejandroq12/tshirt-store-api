# T-Shirt Store API — working agreement

NestJS 11 + Prisma 6 + PostgreSQL 17 service that implements
[`api/openapi.yaml`](api/openapi.yaml). The contract is the specification; the
code follows it, never the other way around.

## Product

The product is the backend API of an online T-shirt store. It gives the store
one place to sell T-shirts in sizes and colors, take Stripe payments, and keep
stock and order history consistent.

Who calls it and what they want:

- **Anonymous visitor:** "Show me the shirts you sell, their sizes, colors and prices."
- **Client:** "Let me like shirts, buy them, pay, track my orders, and
  warn me before a shirt I like sells out."
- **Manager:** "Let me keep the catalogue, images and stock current, move paid
  orders to shipping, send a buyer a link to pay for one shirt, and settle the
  payments the store could not."

Client flow:

1. Browse active products by category and open one to see its SKUs and images.
2. Like a product. Likes decide who gets the low-stock email.
3. Add SKUs to the cart. The cart shows current prices.
4. Create an order from the cart. It is `pending` and freezes items and prices.
5. Create a Payment Intent. Stock is checked again; the amount comes from the order.
6. Stripe sends a signed webhook. The order becomes `paid`, stock drops, and the
   paid quantities leave the cart.
7. Confirmation is the order showing `paid`, with when it reached each status. A confirmation email is not defined.
8. When a liked product's total stock drops to 3 or less, clients who have not
   bought it get one email with a product image.

Manager flow:

1. Create a product in a seeded category.
2. Add SKUs: size, color, price, stock and a unique code.
3. Upload images: a product fallback, or one image shared by several SKUs.
4. Activate the product (needs a fallback primary image), deactivate or retire it.
5. Change price or stock by updating a SKU. A count can name the stock the
   manager saw, so it never erases a sale. The history says why stock moved.
6. Read all orders, or only those in one status, and move them `paid` →
   `processing` → `shipped`.
7. Create a Payment Link for one SKU and quantity. The order exists only after
   Stripe reports payment; the buyer is matched to a client by checkout email.
   The link stops selling when the price changes or the manager switches it off.
8. Get an email about each payment that needs a person, then try it again or
   settle it with a note about what was done.

Rules a user notices:

- Prices are frozen on the order, so a later price change never alters a purchase.
- One `pending` order per client, so payment always targets one known order.
- Stock drops only when payment is confirmed, so unpaid orders never consume stock.
- Carts reserve nothing, so stock is checked again at payment under locks.
- Retired products stay stored, so past orders and SKU codes keep their meaning.
- One low-stock email per client per restock cycle, so clients are not spammed.
- A payment that can never become an order is refunded in full, and so is a paid
  order its client cancels, so a buyer never pays for nothing.
- Cancelling an order a manager is preparing emails the managers, so it is not
  shipped.

Refunds are in scope for two cases, always of the whole payment and once:

- Issue #21: a verified payment that cannot become an order because stock is
  insufficient, the product is inactive or retired, or the order was already
  cancelled. The webhook cancels the `pending` order, if there is one.
- Owner request: the client cancels an order that is `paid` or `processing`.

Once Stripe confirms the refund, the buyer gets one email about it. Every other
webhook failure (another amount or currency, a buyer with no account) goes to
review: a manager tries it again or settles it with a note, and neither one
refunds a payment by itself.

Not done on purpose: category management, manager sign-up, `GET /skus`,
partial refunds, cancellation by a manager, image deletion or reassignment, `/docs`, admin pages.

When in doubt, in this order:

1. **Never oversell.** Stock changes under locks, for every line or none.
2. **Never lose or alter a purchase.** Orders, items and products are never deleted.
3. **Never trust the caller for payment.** Only a verified Stripe webhook sets `paid`.

## The scope rule — read this before proposing anything

This repository is a training deliverable evaluated against a fixed set of
requirements. Work that no requirement asks for is not an improvement here, it
is a defect. The rule has three parts and the third is the one that gets
dropped:

1. **Align to the requirement.** The literal requirement is what gets built.
2. **Document the scenario.** When the literal requirement handles a case
   badly, write the case down. Noticing is worth something; writing it down is
   how that shows.
3. **Implement the extra only if there is time left over** — after the
   requirements are done. Not "it was quick", not "it was already half-built".

### What counts as an anchor

Only these, and only as a quotable sentence:

| Source                                                         | What it anchors                                 |
| -------------------------------------------------------------- | ----------------------------------------------- |
| [`api/openapi.yaml`](api/openapi.yaml)                         | Every operation, status code and payload        |
| [`docs/architecture.md`](docs/architecture.md)                 | Required controls and the payment/webhook flows |
| [`docs/data-lifecycle.md`](docs/data-lifecycle.md)             | State machines and relationship rules           |
| [`docs/implementation-notes.md`](docs/implementation-notes.md) | The numbered application-level rules            |
| [`docs/db.dbml`](docs/db.dbml)                                 | The data model                                  |

Each operation in the contract carries `x-requirement` (which requirement it
serves) and `x-authorization` (who may call it). Quote those instead of
re-deriving them.

**These are not anchors:** "good practice", "OWASP recommends", "a senior
reviewer would flag it", "it makes X work properly", "it was cheap", "a review
asked for it". A review finding something real does not turn it into a
requirement.

If you cannot quote a sentence, the answer is to write the scenario into the
README under _Main design choices_ or _Known limits_ — not to build it.
Run `/anchor <thing>` when unsure.

## Never commit

Do not run `git commit`, `git push`, `git tag` or `git reset --hard`. The
repository owner authors every commit. When work is ready, hand over a proposed
commit breakdown and a PR description instead — `/pr` does this. A `PreToolUse`
hook blocks these commands, so attempting one wastes a turn.

## Commands

| Task              | Command                                 |
| ----------------- | --------------------------------------- |
| Full CI gate      | `/verify` (or the seven below in order) |
| Lint              | `npm run lint`                          |
| Formatting        | `npm run format:check`                  |
| Types             | `npm run typecheck`                     |
| Contract lint     | `npm run lint:api`                      |
| Build             | `npm run build`                         |
| Unit tests        | `npm test` / `npm run test:ci`          |
| End-to-end tests  | `npm run test:e2e`                      |
| Migrate (dev)     | `npm run db:migrate`                    |
| Migrate (test DB) | `npm run db:migrate:test`               |
| Seed              | `npm run db:seed`                       |

`npm run test:e2e` runs `db:migrate:test` first and needs `.env.test` plus
running PostgreSQL and Redis (`docker compose up -d`). It runs `--runInBand` because the
specs truncate tables.

Coverage thresholds are enforced: statements 85, branches 75, functions 80,
lines 85. `index.ts`, `main.ts`, `bootstrap.ts` and `*.module.ts` are excluded
from coverage collection.

## Layout

```text
src/
  auth/            7 operations, JWT bound to a session row, Argon2id passwords
  authorization/   CASL mechanism only — no rules live here
  products/        catalogue reads plus manager writes
  skus/            variants, money as decimal strings
  images/          S3 upload, fallback vs. per-SKU assignment
  cart/            client cart and current-price totals
  orders/          order snapshots, lists, status lifecycle and its history
  health/          GET /health, whether PostgreSQL answers
  payments/        Stripe: Payment Links and Intents, the signed webhook, the SDK façade
  payment-reviews/ the payments a manager has to settle or try again
  notifications/   stock-cycle/, one folder per queue (delivery/ · payment-link-sync/ ·
                   payment-refund/ · refund-email/ · review-alert/ ·
                   cancellation-alert/ · password-changed/ ·
                   reconciliation/) with its names in *.queue.ts, shared
                   helpers in queue/ and manager-mail/
  common/          Problem Details filter, problem types, validation helpers
  config/          environment schema that fails the boot
  logging/         pino, redaction paths, secret scrubber
  mail/            SMTP transport
  prisma/          PrismaService
  security/        the table of rate limits, its decorator and its module
  storage/         S3 primitive
  bootstrap.ts     configureApp() — shared by main.ts and the e2e harness
  main.ts          NestFactory, listen, and a startup-failure handler
test/              *.e2e-spec.ts plus support/ helpers
api/openapi.yaml   the contract — 36 operations
docs/              architecture, data lifecycle, implementation notes, DBML
mcp/               the contract MCP server used by this repository's tooling
```

Every slice that serves contract operations — `auth`, `products`, `skus`,
`images`, `cart`, `orders`, `payments`, `payment-reviews`, `health` — has one shape: the module
with its private CASL registrar (`auth` and `health` have none), the
controllers and the DTO at the root, every other `@Injectable()` provider in `services/`, the response
interfaces in `types/`. `auth` also keeps `guards/` (`JwtAuthGuard`),
`decorators/` and an `index.ts` barrel. `notifications` and the
adapters are not slices and keep their own layout. `SessionPrincipal`
(`src/auth/types/session-principal.ts`) is the user and session a request runs
as; `@CurrentUser()` yields it.

Unit specs live next to their subject as `*.spec.ts` inside `src/`. End-to-end
specs live in `test/` as `*.e2e-spec.ts` with their own Jest config.

## Conventions that are not negotiable

- **Every error is `application/problem+json`.** `ProblemExceptionFilter`
  catches everything. A response with status ≥ 500 carries no `detail`: the
  filter drops the message of a plain `HttpException` at 500 or above, keeping
  its status (the payment routes' 502), rebuilds anything else that is not a
  body-parser 4xx — a `ProblemException` at 500 or above included — as a bare
  500, and logs the scrubbed stack. Never add a `detail` to a server error.
- **Money is a string,** `decimal(10,2)`, matching
  `^(0|[1-9]\d{0,7})\.\d{2}$`. Never a JavaScript number, at any layer.
- **Validation returns 422,** not 400. `ValidationPipe` runs with
  `whitelist: true` and `forbidNonWhitelisted: true`, so an unknown property is
  a rejection, not something ignored.
- **Security is on by default.** `JwtAuthGuard` is registered as `APP_GUARD`
  from `AuthModule`, so every route is authenticated unless it opts out with
  `@Public()` or `@OptionalAuth()`.
- **Eight operations are rate limited.** Sign-up, sign-in and the two
  password-reset routes count per IP address; change-password, the two
  operations that ask Stripe for a payment and image upload count per user.
  Every rule is a row of `src/security/rate-limits.ts`, applied with
  `@RateLimit('name')`, `@LoginThrottle()` or `@PasswordResetThrottle()`. A new
  one needs its 429 in the contract.
- **CASL rules are registered by the feature that owns them,** through a private
  `@Injectable()` registrar implementing `OnModuleInit` that calls
  `CaslAbilityFactory.register`. `src/authorization/` holds the mechanism and no
  rules. Enforce at the controller with `@CheckAbilities()`.
- **There is no `DELETE` for products or SKUs.** Retiring a product is
  `PATCH` with `status: retired`; a database trigger rejects a physical delete.
- **Secrets never reach a log.** A new secret-shaped environment variable must
  be added to `SECRET_VARIABLES` in `src/logging/redaction.ts`, and its
  `.env.example` value must appear in `PUBLISHED_PLACEHOLDERS` in
  `src/config/published-placeholders.ts` — a spec reads the templates from disk
  and fails otherwise.
- **Controller method names match the contract's `operationId` exactly.** The
  repository's tooling relies on this to tell implemented operations from
  planned ones.

## Adding an operation

Use the `nest-operation` skill. It carries the file order, the naming, the error
mapping and the test expectations for this codebase.

## Reading environment files

`.env`, `.env.test` and `.env.seed` hold real credentials and a `PreToolUse`
hook blocks reading them. Read `.env.example`, `.env.test.example` or
`.env.seed.example` instead — same keys, placeholder values.

## Style

Prose in comments and documentation is plain and specific: say what the code
does and why the non-obvious choice was made. No filler, no "Note that", no
restating the code in English. Match the surrounding density. Comments explain
decisions, not syntax.
