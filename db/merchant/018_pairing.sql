-- Keyword pairing. The keywords and customer sentences come from LiveChat's keyword feed; the pairs are made by staff in the bot.
CREATE TABLE kw_feed_keywords (
  keyword VARCHAR(80) NOT NULL PRIMARY KEY, spellings JSON NULL,
  occurrences INT NOT NULL DEFAULT 0, sentences INT NOT NULL DEFAULT 0, chats INT NOT NULL DEFAULT 0, customers INT NOT NULL DEFAULT 0,
  synced_at TIMESTAMP NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE kw_feed_words (
  keyword VARCHAR(80) NOT NULL, word VARCHAR(80) NOT NULL, n INT NOT NULL DEFAULT 0, PRIMARY KEY (keyword, word)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE kw_feed_sentences (
  message_id BIGINT NOT NULL PRIMARY KEY, keyword VARCHAR(80) NOT NULL, text VARCHAR(1000) NOT NULL, customer_id VARCHAR(80) NULL, sent_at DATETIME NULL,
  KEY k_keyword (keyword)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE kw_feed_cursor (keyword VARCHAR(80) NOT NULL PRIMARY KEY, after_id BIGINT NOT NULL DEFAULT 0) ENGINE=InnoDB;
CREATE TABLE kw_pairs (
  id INT AUTO_INCREMENT PRIMARY KEY, keyword VARCHAR(80) NOT NULL, name VARCHAR(120) NOT NULL, words JSON NOT NULL, answer TEXT NULL, position INT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE kw_pairs_live (
  id INT NOT NULL PRIMARY KEY, keyword VARCHAR(80) NOT NULL, name VARCHAR(120) NOT NULL, words JSON NOT NULL, answer TEXT NULL, position INT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE kw_meta (k VARCHAR(40) NOT NULL PRIMARY KEY, v VARCHAR(255) NULL) ENGINE=InnoDB;
