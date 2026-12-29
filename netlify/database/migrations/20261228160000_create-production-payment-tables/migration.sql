CREATE TABLE IF NOT EXISTS production_payment_orders (
  order_id UUID PRIMARY KEY,
  catering_order_id UUID NOT NULL UNIQUE,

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
  catering_synced_at TIMESTAMPTZ,
  catering_sync_claimed_at TIMESTAMPTZ,

  CONSTRAINT production_valid_payment_state CHECK (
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

CREATE TABLE IF NOT EXISTS production_payment_session_claims (
  catering_order_id UUID PRIMARY KEY,
  payment_order_id UUID NOT NULL UNIQUE,

  status TEXT NOT NULL DEFAULT 'creating'
    CHECK (
      status IN (
        'creating',
        'session_created',
        'requires_review'
      )
    ),

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
