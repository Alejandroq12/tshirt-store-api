-- Existing links start true, the state Stripe created them in, so the first
-- reconciliation scan after the deploy turns off the ones that are already
-- not purchasable.
ALTER TABLE payment_links
  ADD COLUMN stripe_active BOOLEAN NOT NULL DEFAULT true;
