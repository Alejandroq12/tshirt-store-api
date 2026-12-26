-- The email that tells the managers a payment is in review. Set when the email
-- is sent, or when the SMTP server refuses every manager for good.
--
-- Payments already in review are left without it on purpose: nobody was told
-- about them, so the first scan writes to the managers about each one.
ALTER TABLE stripe_webhook_events
  ADD COLUMN review_alert_settled_at TIMESTAMPTZ(6);

-- Supports the reconciliation scan that re-enqueues unsent review alerts.
CREATE INDEX idx_webhook_review_alert_pending
  ON stripe_webhook_events (created_at)
  WHERE review_required_at IS NOT NULL AND review_alert_settled_at IS NULL;
