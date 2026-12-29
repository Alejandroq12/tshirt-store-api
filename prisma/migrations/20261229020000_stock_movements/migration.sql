-- One row for every change of a SKU's stock: why it moved, by how much and what
-- was left. The sum of a SKU's rows is its stock.
CREATE TYPE stock_movement_reason AS ENUM ('INITIAL', 'SALE', 'CANCELLATION', 'COUNT');

CREATE TABLE stock_movements (
  id          UUID NOT NULL DEFAULT gen_random_uuid(),
  sku_id      UUID NOT NULL,
  reason      stock_movement_reason NOT NULL,
  quantity    INTEGER NOT NULL,
  stock_after INTEGER NOT NULL,
  order_id    UUID,
  changed_by  UUID,
  created_at  TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT stock_movements_pkey PRIMARY KEY (id),
  CONSTRAINT stock_movements_sku_id_fkey FOREIGN KEY (sku_id)
    REFERENCES product_skus (id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT stock_movements_order_id_fkey FOREIGN KEY (order_id)
    REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT stock_movements_changed_by_fkey FOREIGN KEY (changed_by)
    REFERENCES users (id) ON DELETE RESTRICT ON UPDATE CASCADE,
  -- A sale and a cancellation name their order; no other change has one.
  CONSTRAINT chk_stock_movement CHECK (
    quantity <> 0
    AND stock_after >= 0
    AND (reason IN ('SALE', 'CANCELLATION')) = (order_id IS NOT NULL)
  )
);

-- An order takes the stock of a SKU once and returns it once.
CREATE UNIQUE INDEX uq_stock_movement_order
  ON stock_movements (order_id, sku_id, reason);

CREATE INDEX idx_stock_movements_sku ON stock_movements (sku_id, created_at);

-- The history of a SKU that exists starts with the stock it has now.
INSERT INTO stock_movements (sku_id, reason, quantity, stock_after)
SELECT id, 'INITIAL', stock_quantity, stock_quantity
FROM product_skus
WHERE stock_quantity > 0;
