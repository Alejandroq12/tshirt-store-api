-- When an order reached each status and who moved it. The key allows one row per
-- status, because no status is reached twice. changed_by is null when the system
-- moved the order.
CREATE TABLE order_status_changes (
  order_id   UUID NOT NULL,
  status     order_status NOT NULL,
  changed_by UUID,
  changed_at TIMESTAMPTZ(6) NOT NULL,

  CONSTRAINT order_status_changes_pkey PRIMARY KEY (order_id, status),
  CONSTRAINT order_status_changes_order_id_fkey FOREIGN KEY (order_id)
    REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT order_status_changes_changed_by_fkey FOREIGN KEY (changed_by)
    REFERENCES users (id) ON DELETE RESTRICT ON UPDATE CASCADE
);
