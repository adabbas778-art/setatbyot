ALTER TABLE sandbox_payment_orders
ADD COLUMN IF NOT EXISTS catering_synced_at TIMESTAMPTZ;