-- When a manager switched the link off. Null while the link is allowed to sell.
ALTER TABLE payment_links
  ADD COLUMN disabled_at TIMESTAMPTZ(6);
