-- The price per unit Stripe charges through the link. It is fixed when the link
-- is created, so a later change of the SKU's price can be noticed. A link made
-- before this column has none: its price is only known at Stripe.
ALTER TABLE payment_links
  ADD COLUMN unit_price DECIMAL(10,2);
