ALTER TABLE sandbox_payment_orders
ADD COLUMN IF NOT EXISTS catering_sync_claimed_at TIMESTAMPTZ;