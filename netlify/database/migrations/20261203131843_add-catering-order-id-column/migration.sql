
ALTER TABLE sandbox_payment_orders
ADD COLUMN IF NOT EXISTS catering_order_id UUID;
