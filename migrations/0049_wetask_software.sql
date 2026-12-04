-- Only new application's offer rows; existing shop and Douyin records are retained.
INSERT OR IGNORE INTO software_offers(sku) VALUES
 ('wetask_trial'),('wetask_month'),('wetask_quarter'),('wetask_year'),('wetask_permanent'),('wetask_webhook');
