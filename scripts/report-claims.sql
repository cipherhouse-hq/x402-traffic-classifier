CREATE TABLE IF NOT EXISTS report_claims (
  tx_hash TEXT PRIMARY KEY,
  report_id TEXT NOT NULL,
  authorization_id TEXT NOT NULL UNIQUE,
  token TEXT NOT NULL UNIQUE,
  snapshot TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS report_orders (
  authorization_id TEXT PRIMARY KEY,
  report_id TEXT NOT NULL,
  recovery TEXT NOT NULL UNIQUE,
  tx_hash TEXT UNIQUE,
  snapshot TEXT NOT NULL
);
