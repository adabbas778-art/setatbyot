CREATE UNIQUE INDEX IF NOT EXISTS
  sandbox_payment_catering_order_unique
ON sandbox_payment_orders (catering_order_id)
WHERE catering_order_id IS NOT NULL;
