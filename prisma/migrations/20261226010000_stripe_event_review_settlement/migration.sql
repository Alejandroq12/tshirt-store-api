-- How a person settled a payment in review: when, which manager, and what they
-- did about it. The mark in review_required_at stays, so the event is never
-- processed again.
ALTER TABLE stripe_webhook_events
  ADD COLUMN review_settled_at TIMESTAMPTZ(6),
  ADD COLUMN review_settled_by UUID,
  ADD COLUMN review_note VARCHAR(500);

ALTER TABLE stripe_webhook_events
  ADD CONSTRAINT stripe_webhook_events_review_settled_by_fkey
  FOREIGN KEY (review_settled_by) REFERENCES users (id)
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- The three are written together, and only on an event in review.
ALTER TABLE stripe_webhook_events ADD CONSTRAINT chk_webhook_review
  CHECK (
    num_nonnulls(review_settled_at, review_settled_by, review_note) IN (0, 3)
    AND (review_settled_at IS NULL OR review_required_at IS NOT NULL)
  );

-- Supports the list of payments in review, newest first.
CREATE INDEX idx_webhook_review
  ON stripe_webhook_events (review_required_at DESC, id DESC)
  WHERE review_required_at IS NOT NULL;
