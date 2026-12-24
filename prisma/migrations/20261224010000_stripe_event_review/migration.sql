-- Set when no retry can settle the event and a person has to decide: a charge
-- that does not match its order, a buyer who still has no account after a day,
-- or a refund Stripe could not make. The reason is in error_message. Clearing
-- the column hands the event back to the reconciliation scan.
ALTER TABLE stripe_webhook_events
  ADD COLUMN review_required_at TIMESTAMPTZ(6);
