-- A low-stock notification ends either sent or dropped. The worker drops it
-- when the audience no longer holds at send time or the SMTP server refuses
-- the recipient for good.
CREATE TYPE "stock_notification_drop_reason" AS ENUM ('PRODUCT_UNAVAILABLE', 'NOT_LIKED', 'PURCHASED', 'RESTOCKED', 'RECIPIENT_REFUSED');

ALTER TABLE "stock_notifications" ADD COLUMN     "drop_reason" "stock_notification_drop_reason",
ADD COLUMN     "dropped_at" TIMESTAMPTZ(6);

-- Dropped has both a time and a reason, and a sent row is never dropped.
ALTER TABLE stock_notifications ADD CONSTRAINT chk_stock_notice_outcome
  CHECK (
    (dropped_at IS NULL) = (drop_reason IS NULL)
    AND (sent_at IS NULL OR dropped_at IS NULL)
  );

-- Pending now means neither sent nor dropped, so the reconciliation scan
-- skips dropped rows.
DROP INDEX idx_stock_notice_pending;

CREATE INDEX idx_stock_notice_pending
  ON stock_notifications (id)
  WHERE sent_at IS NULL AND dropped_at IS NULL;
