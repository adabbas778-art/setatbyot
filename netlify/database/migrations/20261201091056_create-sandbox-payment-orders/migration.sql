-- Write your migration SQL here
--
-- Example:
--   CREATE TABLE IF NOT EXISTS users (
--     id SERIAL PRIMARY KEY,
--     name TEXT NOT NULL,
--     created_at TIMESTAMP DEFAULT NOW()
--   );

CREATE TABLE IF NOT EXISTS sandbox_payment_orders (
  order_id UUID PRIMARY KEY,

  amount NUMERIC(12,2) NOT NULL
    CHECK (amount > 0),

  currency VARCHAR(3) NOT NULL,

  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'paid')),

  session_kid TEXT NOT NULL UNIQUE,
  session_public_key JSONB NOT NULL,

  transaction_id TEXT UNIQUE,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ,

  CONSTRAINT valid_payment_state CHECK (
    (
      status = 'pending'
      AND transaction_id IS NULL
      AND paid_at IS NULL
    )
    OR
    (
      status = 'paid'
      AND transaction_id IS NOT NULL
      AND paid_at IS NOT NULL
    )
  )
);
