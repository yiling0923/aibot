-- Each pair keeps the customer sentences staff dragged into it (examples the bot also recognises word for word).
ALTER TABLE kw_pairs ADD COLUMN sentences JSON NULL;
ALTER TABLE kw_pairs_live ADD COLUMN sentences JSON NULL;
