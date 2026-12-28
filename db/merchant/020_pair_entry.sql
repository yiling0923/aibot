-- A pair can point to a Knowledge base entry (by its name): the bot then answers with that entry's answer, in the customer's language.
-- A pair with no entry keeps the answer text typed in the pair.
ALTER TABLE kw_pairs ADD COLUMN entry_key VARCHAR(120) NULL;
ALTER TABLE kw_pairs_live ADD COLUMN entry_key VARCHAR(120) NULL;
