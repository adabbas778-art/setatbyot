CREATE TABLE IF NOT EXISTS sandbox_payment_session_claims (
  catering_order_id UUID PRIMARY KEY,
  payment_order_id UUID NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'creating'
    CHECK (status IN ('creating', 'session_created', 'requires_review')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
