-- Admin can switch a single size (variant) off when it isn't available.
-- Shoppers then see "Not available — get in touch with the team to know
-- when it will be" and can't add it to an order. Default: available.
ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS is_available BOOLEAN NOT NULL DEFAULT true;
