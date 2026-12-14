-- KV-compatible table for src/d1-store.mjs. Run once on the production D1 database:
--   npx wrangler d1 execute cipherhouse-seller-claims --remote --file scripts/kv-store.sql
CREATE TABLE IF NOT EXISTS kv_store (
  ns TEXT NOT NULL,
  key TEXT NOT NULL,
  part INTEGER NOT NULL DEFAULT 0,
  value TEXT,
  metadata TEXT,
  expires_at INTEGER,
  PRIMARY KEY (ns, key, part)
);
CREATE INDEX IF NOT EXISTS kv_store_expires ON kv_store (expires_at) WHERE expires_at IS NOT NULL;
