-- The history of the orders that exist, with the dates they already keep. When
-- an order started processing or was shipped was never stored, so those rows are
-- left out instead of guessed.
INSERT INTO order_status_changes (order_id, status, changed_by, changed_at)
-- A Payment Link order starts paid: it was never pending.
SELECT o.id, 'PENDING'::order_status, o.client_id, o.created_at
FROM orders o
WHERE o.payment_method = 'PAYMENT_INTENT'
UNION ALL
SELECT o.id, 'PAID'::order_status, NULL::uuid, o.paid_at
FROM orders o
WHERE o.paid_at IS NOT NULL
UNION ALL
-- Only the client cancels, except when the webhook could not serve a payment.
-- That order was never paid and its event carries the refund with this reason.
SELECT
  o.id,
  'CANCELLED'::order_status,
  CASE
    WHEN o.paid_at IS NULL AND EXISTS (
      SELECT 1
      FROM stripe_webhook_events e
      WHERE e.order_id = o.id
        AND e.refund_payment_intent_id IS NOT NULL
        AND e.error_message LIKE '%the order was cancelled%'
    ) THEN NULL
    ELSE o.client_id
  END,
  o.cancelled_at
FROM orders o
WHERE o.cancelled_at IS NOT NULL;
