# Data lifecycle and relationship rules

The consumer contract is [openapi.yaml](../api/openapi.yaml). This file records
only the storage-facing rules that affect it.

## Products and SKUs

- Products expose exactly three states: `active`, `inactive`, and `retired`.
- `inactive` is temporary and may return to `active`.
- `retired` is permanent, but the product remains stored.
- Products are never physically deleted. Retirement is requested through
  `PATCH /products/{productId}`.
- Activating a product requires a usable product fallback primary image. A
  product without one stays inactive, so the low-stock email always has an
  image to include.
- Retirement is terminal for the status. Name, description, and category stay
  editable after retirement.

| API status | Stored values |
|---|---|
| `active` | `is_active=true`, `deleted_at=null` |
| `inactive` | `is_active=false`, `deleted_at=null` |
| `retired` | `is_active=false`, `deleted_at=<retirement timestamp>` |

The always-returned API field `retiredAt` is the stored `deleted_at` value, or
null for active/inactive products.

- A SKU has no lifecycle state of its own. It is purchasable while its product
  is `active` and its stock is above zero. The contract permits field updates
  through `PATCH /skus/{skuId}` and exposes no SKU status or DELETE operation.
- `sku_code` is supplied by a manager and is unique across the store
  (`uq_skus_code`). One product cannot repeat a size and color pair
  (`uq_sku_variant`). A retired product keeps its codes, so they are never
  reused.

## Images

- Every image asset is owned by one product and stores one S3 object.
- An image with `is_fallback=true` has no `sku_image_assignments` and is a
  general product fallback. The upload transaction creates either that scope
  or a non-fallback asset with one or more assignments, never both.
- `sku_image_assignments` is a many-to-many relationship: one image may serve
  several SKUs, and one SKU may use several images.
- Composite foreign keys require the image and SKU in an assignment to belong
  to the same product.
- There is at most one product fallback primary and at most one primary image
  per SKU.
- The contract creates image associations during upload. It does not expose
  image deletion, reordering, or later reassignment operations.
- Uploads accept `image/jpeg`, `image/png`, and `image/webp` up to 5 MB, and
  the stored URL is permanent and public, because product images are readable
  by anonymous visitors.
- `images: []` and a null primary can only appear on an `inactive` or `retired`
  product, because activation requires a usable fallback primary.

## Likes

A like is a per-client product state. Internally, the
`(client_id, product_id)` row exists for `liked: true` and is absent for
`liked: false`. The API changes both states with one idempotent PATCH
operation; it does not expose a DELETE unlike operation.

## Orders, carts, and stock

- Orders and order items are never deleted.
- Order items retain product, SKU, quantity, and price snapshots.
- Cart items are real mutable resources and may be deleted.
- A client has at most one `pending` order (`uq_one_pending_order`). A second
  `POST /orders` before paying or cancelling the first returns 409.
- Order status moves `pending` → `paid` only through a verified Stripe
  webhook. A manager moves `paid` → `processing` → `shipped`. The client who
  owns the order may cancel it while it is `pending`, `paid` or `processing`;
  any other transition answers 409. Cancelling a `pending` order also cancels its
  Payment Intent at Stripe after the cancellation commits.
- Stock is decremented when a payment webhook marks an order paid, never when
  an item is added to a cart or when a pending order is created. The cart
  therefore reserves nothing.
- Successful-payment processing locks affected Products and SKUs in stable ID
  order and validates every frozen order line. Stock is decremented in full for
  every line or not at all. The paid status, stock changes, cart reconciliation,
  stock-cycle evaluation, and processed-event marker commit in one transaction.
  An insufficient line leaves stock and cart unchanged; partial stock
  deductions are forbidden. Such a payment is refunded, as described below.
- A 204 webhook response acknowledges durable event receipt, not completed
  business processing. A scan scheduled every 30 s claims stored events with
  `processed_at IS NULL` and `review_required_at IS NULL` using `FOR UPDATE
  SKIP LOCKED` and enqueues their ids; the reconciliation worker reruns the
  same idempotent handler on each until processing succeeds or the event goes
  to review. A succeeded Payment Intent is looked up by its `orderId` metadata
  when that is a UUID, otherwise by stored intent id. One that matches no local
  order — in practice the one Stripe emits alongside a Checkout Session — is
  marked processed with that reason recorded and no business action, so it is
  not retried. A completed Checkout Session that did not come from a Payment
  Link is settled the same way.
- For a Payment Intent, cart reconciliation subtracts the frozen order quantity
  from the current cart quantity for each SKU. A positive remainder is kept,
  a zero-or-negative remainder deletes the row, and a missing row is ignored.
  Thus the webhook never removes more than the paid quantity. Payment Link
  purchases do not alter a cart.
- Cancelling a paid or processing order returns its items' quantities to
  stock and refunds the payment, as described below. No field of the order
  represents the refund.

### The history of an order

- `order_status_changes` keeps when an order reached each status and who moved
  it. The row is written in the transaction that stores the status. Its key is
  the order and the status, because no status is reached twice; a repeated
  Stripe event finds the order settled and writes nothing.

| Status | Date | `by` |
| --- | --- | --- |
| `pending` | `created_at` | `client` |
| `paid` | `paid_at`, the date of the Stripe event | `system` |
| `processing`, `shipped` | when a manager moved it | `manager` |
| `cancelled` | `cancelled_at` | `client`, or `system` when a payment could not be served |

- A Payment Link order starts in `paid`; it was never `pending`.
- The API returns the history as `statusHistory`, with the side that moved the
  order and never the id of a manager, because the client reads it too. It is
  sorted by status, not by date: Stripe dates an event in whole seconds, so a
  quick payment can carry an earlier date than its order.
- Orders older than the table have the rows their own dates allow: `pending`,
  `paid` and `cancelled`. One cancelled by the webhook is recognised because it
  was never paid and its event carries the refund.

### Counts and the history of the stock

- `updateSku` stores the number a manager counted. With `expectedStockQuantity`
  the number is stored only if the stock is still the one the manager saw.
  Both are compared under the SKU's lock: when a sale got there first, the
  answer is 409 `stock-changed` with `currentStockQuantity`, and nothing in the
  request is stored. Without it the count replaces whatever is there.
- Every change of a SKU's stock writes a `stock_movements` row in the statement
  that makes the change, or with the SKU when it is created. The sum of the rows
  of a SKU is its stock.

| Reason | When | Order | Manager |
| --- | --- | --- | --- |
| `INITIAL` | The SKU is created with stock | no | who created it; none for the seed |
| `SALE` | A webhook pays an order | yes | no |
| `CANCELLATION` | The client cancels a paid or processing order | yes | no |
| `COUNT` | A manager sets the stock | no | who set it |

- The quantity of a count is its difference with the stock under the lock. A
  count equal to the stock writes no row.
- `uq_stock_movement_order` lets an order take the stock of a SKU once and
  return it once.
- Rows are never changed or deleted. Managers read them, newest first, with
  `listStockMovements`.
- The history of a SKU older than the table starts with one `INITIAL` row for
  the stock it had when the migration ran, with no manager.

## Paying an order

- An order has at most one open Payment Intent. Its id is stored on the order,
  its client secret never is: Stripe is asked for it each time.
- `POST /payment-intents` for an order that already has one checks the products
  and the stock again, reads the intent from Stripe and answers by its state:

| State at Stripe | Answer |
|---|---|
| `requires_payment_method`, `requires_confirmation`, `requires_action` | 200 with the same `clientSecret` |
| `processing`, `requires_capture`, `succeeded`, or one this code does not know | 409 `payment-in-progress` |
| `canceled` | 201 with a new one, which replaces it on the order |

- Stripe may cancel an intent on its own after too many failed attempts. The new
  one is created under the key `<order id>-<cancelled intent id>`: the key of the
  first one, the order id, would return the cancelled intent again.
- Requests at the same time get one intent from Stripe, through that key. One of
  them stores it and answers 201; the others find it stored and answer 200. If
  the order was cancelled meanwhile, the new intent is cancelled at Stripe.
- A total that Stripe does not charge, such as one under 0.50 USD, answers 409
  `amount-not-chargeable`, and so does a Payment Link. The order stays `pending`,
  and the client can cancel it.

## The refund of a cancelled order

- When the client cancels an order that has `paid_at`, the same transaction
  that cancels it records the refund on the stored event that paid it. The
  cancellation, the stock and the refund commit together or not at all.
- The Payment Intent is read from the event, because a Payment Link order stores
  none. When no stored event can give it, the order is still cancelled and an
  error line, `cancelled order has no stored payment to refund`, asks for the
  money to be returned by hand.
- From there it is the refund described below: sent after the commit, whole, once per Payment Intent, and re-enqueued by the scan until it finishes.
  A later event of the same payment finds the order paid and records nothing.
- Orders cancelled before this existed are not refunded automatically.

## The alert about a cancelled shipment

- Cancelling a `processing` order sets `orders.cancellation_alert_due_at` in the
  same transaction, because a manager may be packing it. One email to every
  manager gives the order id and its lines and says not to ship it.
- The mark is cleared when the email is sent. It is also cleared, with an error
  line, when there are no managers or the server refuses every one for good. Any
  other failure is retried, and the reconciliation scan re-enqueues every order
  still marked.
- The mark is cleared without changing `updated_at`, which the client can see.

## Refunds of payments that cannot become an order

- A verified payment is refunded in full, automatically, only when it can never
  become an order: a line's stock is insufficient, a product is inactive or
  retired, or the Payment Intent paid an order that is already `cancelled`.
- In one transaction, a `pending` order moves to `cancelled`, the webhook event
  is marked processed with its reason, and the event records the Payment
  Intent to refund. Stock and cart are not touched. A Payment Link sale has no
  order; the payment to refund is the session's `payment_intent`.
- Stripe is called after the commit, by a retried job on its own queue, with
  one idempotency key per Payment Intent. The reconciliation scan re-enqueues
  every recorded refund that has not finished.
- A payment ends as an order or as a refund, and never as two refunds. It is
  both only when the client cancels the order it paid. Stripe may report one
  payment with two events that have different ids, so comparing event ids is not
  enough.
- `uq_webhook_refund_intent` lets one event per Payment Intent record a refund.
  A Payment Link sale looks for its order and for a recorded refund again after
  it locks the product, because another event may have settled the same payment
  while this one waited. When a refund is already recorded, the event is marked
  processed with that reason: no order, no stock change and no second refund. A
  repeated event of an order that was cancelled and refunded is settled the
  same way.
- When Stripe reports the payment already refunded, the refund counts as done.
  The event stores the Stripe refund id, when Stripe returned one, and the time
  the refund finished. The API never returns them: the contract says "refund
  data is not returned".
- No other payment is refunded automatically. It is retried or it goes to a
  person, as described below.

## The refund email

- Issue #21 reports a buyer with "no news about what is going to happen". The
  buyer gets one email per refund, only after Stripe confirms the refund and
  `refunded_at` is stored.
- It goes to the order's client, or to the email of the Checkout Session when a
  Payment Link sale left no order. It gives the amount and the currency, says
  that the order was cancelled, if it had been paid, or that it could not be
  completed, and that the bank may take 5 to 10 business days, and names the
  order when there is one.
- `refund_email_settled_at` is set when the email is sent, or when the SMTP
  server refuses the recipient for good. Any other failure is retried,
  including a refusal of the sender.
- The email has its own queue and job, so a failed email never repeats the
  refund. The job carries only the event id. The reconciliation scan
  re-enqueues every email that is not settled.
- The buyer of a payment in review gets no email.

## Payments that need a person

- `stripe_webhook_events.review_required_at` marks a payment the system cannot
  settle, and `error_message` holds the reason. Whether to refund it, fix the
  data or retry it is that person's decision, so nothing is refunded here.
- Goes to review at once, because no retry can change it: an amount or currency
  other than the order's, a Payment Link total other than the one of the link, an event with incomplete payment data, and an order that can no
  longer be paid with that intent.
- Retried for 24 hours, counted from the date of the Stripe event, and then sent
  to review: a Payment Link buyer with no client account, who may still sign
  up, and an order that has not stored its Payment Intent id yet.
- Retried without a limit: failures of PostgreSQL, Redis or Stripe, and
  conflicts with a concurrent change.
- A refund that Stripe returns as `failed` or `canceled` goes to review and is
  not marked as done. Stripe asks for the money to be returned another way.
- A refund request that Stripe refuses goes to review at once with Stripe's code,
  such as `charge_disputed`, because it would refuse it again. So does a finished
  refund that Stripe cannot find when it is checked.
- An event in review is not processed again, writes one error line to the log,
  with ids only, and is reported to the managers by email, as described below.
  A manager settles it or tries it again, as described next.

## How a manager settles a payment

- Four operations, for managers only: `listPaymentReviews`, `getPaymentReview`,
  `settlePaymentReview` and `retryPaymentReview`. The id of a review is the id of
  the stored event, which the alert carries.
- A review is open while `review_required_at` is set and `review_settled_at` is
  not. Settling it stores when, which manager and a note of 1 to 500 characters.
  It moves no money: it records what the person did elsewhere. The event keeps
  its mark, so nothing processes, refunds, checks or reports it again. It cannot
  be reopened.
- A retry clears `review_required_at` and enqueues what failed: the payment when
  `processed_at` is not set, otherwise its refund. If the cause is still there,
  the event returns to review and the managers get another alert.
- Before a payment is retried, Stripe is asked whether any of it was refunded,
  because a payment returned by hand would become a paid order. If so, or if the
  refund had finished and the bank sent it back, the answer is 409. If Stripe
  does not answer, it is 502 and the mark stays.
- Stripe's answer covers refunds only. A payment whose dispute the store lost is
  not a refund, so a manager settles that one instead of retrying it.
- Both writes match only an open review, so of several managers, or of a
  settlement and a retry at the same time, one wins.

## The review alert

- Every payment that goes to review sends one email to all users with the
  `MANAGER` role. It gives the reason, the Stripe event, the order when the
  event names one, and the id of the stored row.
- It is a single message to every manager, so a retry never reaches some of them
  twice. When the SMTP server refuses some addresses, the others still receive
  it.
- `review_alert_settled_at` is set when the email is sent. It is also set, with
  an error line in the log, when the server refuses every manager for good or
  when there are no managers, because a retry would change nothing. Any other
  failure is retried.
- The alert has its own queue and job, which carries only the event id. The
  reconciliation scan re-enqueues every alert that is not settled, including
  those of payments that were in review before alerts existed.
- Sending an event to review clears `review_alert_settled_at`. A payment that was
  handed back and returns to review is therefore reported again.

## Refunds that fail later

- Stripe can accept a refund and report it as `failed` or `canceled` days later:
  a bank may return the money up to 30 days after, and Stripe cancels a refund
  that stays pending for 45 days.
- The reconciliation scan asks Stripe about each finished refund once a day,
  for 46 days counted from `refunded_at`. `refund_checked_at` holds the last time
  Stripe confirmed it. A refund with no Stripe id cannot be asked about.
- One that no longer holds goes to review, with the refund id in the reason, and
  the managers get the alert. It keeps `refunded_at`: `chk_webhook_refund`
  requires it beside the refund id, and without it the money would be sent a
  second time.
- It cannot be retried: the answer is 409. A manager settles it once the buyer
  was paid another way.

## Payment Links

- A Payment Link sells a fixed quantity of one SKU at the price the SKU had when
  the link was created. `payment_links.unit_price` keeps that price.
- A link is live when no manager switched it off, its product is active and not
  retired, its SKU's stock is at least the link's quantity, and the SKU still
  costs `unit_price`. When any of these stops being true the link is turned off
  at Stripe; when all of them hold again it is turned on, unless a manager
  switched it off.
- `disabled_at` is when a manager switched it off with `updatePaymentLink`.
  Repeating the request keeps the first time. Switching it on clears the column
  and leaves the rest of the rule in charge.
- `payment_links.stripe_active` holds the last state Stripe confirmed; the API
  returns it as `active`. A new link starts `true`, because Stripe creates it
  active.
- A change of a SKU's price or stock, of a product's status, or of the switch
  enqueues the links it affects once it is stored. The request never waits for
  Stripe and never fails because of it.
- The reconciliation scan, every 30 s, selects the links whose stored state
  differs from the rule and enqueues one job per link. It covers what no request
  enqueues, such as the last units sold, and what did not reach Redis. The job
  reads the link again, sets it active or inactive at Stripe, and only then
  stores the new state. If Stripe fails, the row is unchanged and a later scan
  selects it again.
- Until the job finishes a link can still be paid. The webhook rechecks the
  product and the stock and refunds a sale it cannot serve. A buyer who paid the
  price they saw gets the order, whatever the SKU costs now. A total other than
  `unit_price` times the quantity goes to review.
- A link created before `unit_price` existed has none. It keeps selling at the
  price Stripe holds, and only a manager can stop it for its price.

## Sessions and passwords

- A session row is created at sign-up or sign-in and revoked, never deleted.
- The refresh token is not rotated; refreshing issues a new access token only.
- A password change or a password reset revokes every session belonging to that
  user, including the caller's own session on a change.
- Sign-in stores its session only while the password hash it verified is still
  current, read under a share lock on the user row, so a change or reset that
  commits meanwhile either refuses the sign-in or revokes its new session. A
  change replaces only the hash it verified, so it never overwrites a reset
  that committed first.
- The password-changed email is queued after the change or reset commits.
  The job carries only the user id; the worker reads the current address and
  sends it with the same attempts and backoff as the other jobs. When Redis
  does not take the job within 2 s, the email is sent once from memory, so a
  change never fails because of its email.
- The reset email carries the token, so it is never queued: Redis would store
  the secret. It is sent once from memory after the response, and on SIGTERM
  `MailService` waits for every send in progress before it closes the SMTP
  transport.

## Request limits

| Operation | Limit | Counted by |
| --- | --- | --- |
| `signUp` | 10 an hour | address |
| `login` | 10 every 15 minutes | address |
| `forgotPassword`, `resetPassword` | 5 every 15 minutes | address |
| `changePassword` | 5 every 15 minutes | user |
| `createPaymentIntent`, `createPaymentLink` | 30 every 15 minutes | user |
| `uploadProductImage` | 60 every 15 minutes | user |

- Each operation counts apart, and every request counts, successful or not. The
  next one answers 429 with `Retry-After`. The numbers are the defaults of the
  `*_RATE_LIMIT` and `*_RATE_TTL_SECONDS` variables.
- The limit is checked before the work it protects: before the password is
  hashed, before Stripe is asked, before the image is read. On payments and
  uploads the role is checked first, so a caller who may not use the operation
  gets 403 and is not counted.
- Passwords are hashed two at a time, because each hash takes 19 MiB and a
  thread Node also needs for other work. The others wait in order. When 100
  wait, the next sign-up, sign-in, reset or change answers 429 without
  `Retry-After`; a sign-in refused this way is never reported as a wrong
  password.

## Low-stock notifications

- Webhook decrements, stock restorations on cancelling a paid or processing
  order, SKU stock updates, and SKU creation are serialized per Product by
  locking its Product row before its SKU rows. Low stock is the aggregate SKU stock crossing from `> 3` to `<= 3`;
  this includes jumps such as 5 to 2. Staying at or below 3 does not trigger
  another notification.
- A client is in the audience when the product is active, they like it, and
  they have no order line for any of its SKUs in an order that is paid and not
  cancelled. A paid-then-cancelled order therefore does not count as a
  purchase. An inactive or retired product warns no one, because no client can
  buy it, but its cycle still advances.
- `products.low_stock_cycle` increments exactly once when aggregate stock
  crosses from `<= 3` to `> 3`. Staying above 3 does not increment it.
  `uq_stock_notice_cycle` allows one email per client, product, and cycle, so a
  client is warned once per low-stock event and a restock is what makes a later
  email possible.
- A crossing creates a pending `stock_notifications` row in the stock mutation
  transaction. BullMQ receives only that row's id after commit. The worker
  reloads the current email address and fallback image, sends the email, and
  then records `stock_at_send` and `sent_at`.
- Right before sending, the worker checks the audience again: the product is
  active and not retired, the client still likes it, the client has not bought
  it, and its total stock is still 3 or less. When any of these no longer
  holds, the email is not sent and the row is dropped.
- A notification ends one of two ways: sent, with `sent_at`, or dropped, with
  `dropped_at` and `drop_reason`. Never both; `chk_stock_notice_outcome`
  enforces it. A dropped row is final, and the reconciliation scan skips it.
- An SMTP server that refuses the recipient for good — a 5xx answer to
  `RCPT TO` — drops the row instead of retrying it. A refusal of the sender
  (`MAIL FROM`) or any other failure is retried, because it is not the
  recipient's fault and would otherwise drop every pending email.
