-- When Stripe was last asked whether a finished refund still holds. A bank can
-- return the money days after Stripe accepted the refund. NULL until the first
-- check, which counts its day from refunded_at.
ALTER TABLE stripe_webhook_events
  ADD COLUMN refund_checked_at TIMESTAMPTZ(6);

-- Supports the reconciliation scan that checks recent refunds. A refund with no
-- Stripe id cannot be looked up.
CREATE INDEX idx_webhook_refund_check
  ON stripe_webhook_events (refunded_at)
  WHERE stripe_refund_id IS NOT NULL;
