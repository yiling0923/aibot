-- Audit log: who did what, from which address, and whether it worked (and why not). Only admins read it. Rows are deleted after AUDIT_KEEP_DAYS (default 90).
CREATE TABLE IF NOT EXISTS audit_log (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  username VARCHAR(100) NULL,
  role VARCHAR(20) NULL,
  merchant VARCHAR(64) NULL,
  action VARCHAR(80) NOT NULL,
  detail VARCHAR(400) NULL,
  ok TINYINT(1) NOT NULL,
  reason VARCHAR(300) NULL,
  ip VARCHAR(64) NULL,
  KEY audit_at (at),
  KEY audit_merchant_at (merchant, at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
