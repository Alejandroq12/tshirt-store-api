-- The refund of a payment that cannot become an order. The webhook records
-- the Payment Intent to refund in the transaction that settles the event; the
-- refund job stores Stripe's refund id and the time after Stripe answers.
ALTER TABLE stripe_webhook_events
  ADD COLUMN refund_payment_intent_id VARCHAR(255),
  ADD COLUMN stripe_refund_id VARCHAR(255),
  ADD COLUMN refunded_at TIMESTAMPTZ(6);

-- A refund is recorded only on a settled event, and finishes only after it
-- was recorded. stripe_refund_id may stay NULL on a finished refund: Stripe
-- answers charge_already_refunded without the refund's id.
ALTER TABLE stripe_webhook_events ADD CONSTRAINT chk_webhook_refund
  CHECK (
    (refund_payment_intent_id IS NULL OR processed_at IS NOT NULL)
    AND (refunded_at IS NOT NULL OR stripe_refund_id IS NULL)
    AND (refunded_at IS NULL OR refund_payment_intent_id IS NOT NULL)
  );

-- Supports the reconciliation scan that re-enqueues unfinished refunds.
CREATE INDEX idx_webhook_refund_pending
  ON stripe_webhook_events (created_at)
  WHERE refund_payment_intent_id IS NOT NULL AND refunded_at IS NULL;
