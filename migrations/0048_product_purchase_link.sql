-- Catalog entries may direct shoppers to a dedicated package-selection page.
-- Existing products retain their normal inventory and checkout behavior.
ALTER TABLE products ADD COLUMN purchase_url TEXT;
