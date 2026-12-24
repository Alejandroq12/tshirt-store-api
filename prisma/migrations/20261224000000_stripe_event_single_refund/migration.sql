-- Stripe may report one payment with two events. Only one of them may record
-- its refund: a second row would send the same money back again once Stripe
-- has pruned the idempotency key.
--
-- This fails when a payment already has two recorded refunds. Do not delete
-- either row to make it pass; both are the record of a purchase. Compare them
-- with Stripe first.
CREATE UNIQUE INDEX uq_webhook_refund_intent
  ON stripe_webhook_events (refund_payment_intent_id)
  WHERE refund_payment_intent_id IS NOT NULL;
