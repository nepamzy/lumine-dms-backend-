-- Admin can "deauthorise" (reverse) a manually authorised payment that was
-- recorded by mistake. The row is kept for the audit trail, marked
-- 'reversed' (so it no longer counts toward anything), with who/when/why.
ALTER TABLE order_payments DROP CONSTRAINT IF EXISTS order_payments_status_check;
ALTER TABLE order_payments ADD CONSTRAINT order_payments_status_check
  CHECK (status IN ('pending', 'successful', 'failed', 'reversed'));
ALTER TABLE order_payments ADD COLUMN IF NOT EXISTS reversed_at TIMESTAMPTZ;
ALTER TABLE order_payments ADD COLUMN IF NOT EXISTS reversed_by UUID REFERENCES users(id);
ALTER TABLE order_payments ADD COLUMN IF NOT EXISTS reversal_reason VARCHAR(255);
