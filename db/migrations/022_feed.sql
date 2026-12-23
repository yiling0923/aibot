-- Keyword pairing: where the bot reads the merchant's keyword feed from LiveChat (the "open API"). The token is stored encrypted, like the AI keys.
ALTER TABLE merchants ADD COLUMN feed_base_url VARCHAR(255) NULL, ADD COLUMN feed_token_enc TEXT NULL, ADD COLUMN feed_token_last4 VARCHAR(8) NULL;
