-- Owner revenue share: a second admin login (users.is_owner) that has a
-- Paystack subaccount receiving a fixed % of each eligible online payment,
-- up to a lifetime cap, after which the subaccount is disabled.
ALTER TABLE users ADD COLUMN is_owner BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE owner_revenue_share (
    id                    SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1), -- single row
    settlement_bank       VARCHAR(10),
    account_number        VARCHAR(20),
    account_name          VARCHAR(150),
    subaccount_code       VARCHAR(50),
    share_percent         NUMERIC(5,2)  NOT NULL DEFAULT 10,
    cap_amount            NUMERIC(12,2) NOT NULL DEFAULT 50000,
    status                VARCHAR(20)   NOT NULL DEFAULT 'not_configured'
                          CHECK (status IN ('not_configured', 'active', 'disabled')),
    disabled_at           TIMESTAMPTZ,
    paystack_deactivated  BOOLEAN       NOT NULL DEFAULT false,
    updated_at            TIMESTAMPTZ   NOT NULL DEFAULT now()
);
INSERT INTO owner_revenue_share (id) VALUES (1);
ALTER TABLE owner_revenue_share ENABLE ROW LEVEL SECURITY;

-- The naira slice of each Paystack payment routed to the owner subaccount.
-- Cap tracking = SUM(owner_share) over successful payments.
ALTER TABLE order_payments ADD COLUMN owner_share NUMERIC(12,2) NOT NULL DEFAULT 0;
