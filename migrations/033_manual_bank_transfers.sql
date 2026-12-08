-- Manual bank-transfer payments (Paystack cut off). A buyer taps Pay, gets
-- the company account details plus a unique reference (e.g. CHR-COS-156),
-- transfers, then presses "I've paid". The row stays 'pending' until an
-- admin approves (-> 'successful') or rejects (-> 'failed') it.
--   submitted_at NULL      = details shown, buyer hasn't said they paid yet
--   submitted_at NOT NULL  = awaiting admin review
ALTER TABLE order_payments ADD COLUMN payment_method VARCHAR(20) NOT NULL DEFAULT 'paystack';
ALTER TABLE order_payments ADD COLUMN transfer_reference VARCHAR(40) UNIQUE;
ALTER TABLE order_payments ADD COLUMN submitted_at TIMESTAMPTZ;
ALTER TABLE order_payments ADD COLUMN reviewed_by UUID REFERENCES users(id);
ALTER TABLE order_payments ADD COLUMN reviewed_at TIMESTAMPTZ;
ALTER TABLE order_payments ADD COLUMN review_note VARCHAR(255);
CREATE INDEX idx_order_payments_review ON order_payments(status, submitted_at);
