-- Set when a client cancels an order a manager was already preparing, and
-- cleared once the managers were told not to ship it. Orders cancelled before
-- this column existed stay without it: nobody is preparing them now.
ALTER TABLE orders
  ADD COLUMN cancellation_alert_due_at TIMESTAMPTZ(6);

-- Supports the reconciliation scan that re-enqueues unsent alerts.
CREATE INDEX idx_orders_cancellation_alert_due
  ON orders (id)
  WHERE cancellation_alert_due_at IS NOT NULL;
