-- The email that tells a buyer their payment was refunded. Set when the email
-- is sent, or when the SMTP server refuses the recipient for good.
ALTER TABLE stripe_webhook_events
  ADD COLUMN refund_email_settled_at TIMESTAMPTZ(6);

-- Refunds finished before this feature are settled here, so the first scan
-- does not write to buyers about old payments.
UPDATE stripe_webhook_events
SET refund_email_settled_at = now()
WHERE refunded_at IS NOT NULL;

-- Supports the reconciliation scan that re-enqueues unsent refund emails.
CREATE INDEX idx_webhook_refund_email_pending
  ON stripe_webhook_events (created_at)
  WHERE refunded_at IS NOT NULL AND refund_email_settled_at IS NULL;
