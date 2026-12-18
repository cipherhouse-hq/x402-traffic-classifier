// KV-compatible store backed by D1.
// The free Workers plan allows 1,000 KV writes a day for the whole account; D1 allows
// 100,000 row writes a day. Callers keep the KV surface (get, put, delete, list).
// A key that was never written to D1 is read from the legacy KV namespace, so values
// stored before the move carry forward without a copy step. Deletes leave a tombstone
// row so a legacy value cannot reappear.
//
// Schema (scripts/kv-store.sql):
//   kv_store(ns, key, part, value, metadata, expires_at) PRIMARY KEY (ns, key, part)

// D1 rows are capped at 2 MB. Long values are split across parts of at most CHUNK chars.
export const CHUNK = 500_000;
const SWEEP_RATE = 0.02;
const MAX_PARAMS = 100; // D1's limit on bound parameters per query.

export const isD1 = db => !!db && typeof db.prepare === "function" && typeof db.batch === "function";

function prefixEnd(prefix) {
  if (!prefix) return "\u{10FFFF}";
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

export function d1Store(db, ns, legacy = null, { now = () => Date.now(), random = Math.random } = {}) {
  const alive = row => row.value !== null && !(row.expires_at && row.expires_at <= now());
  return {
    backend: "d1",
    async get(key, type) {
      const { results = [] } = await db
        .prepare("SELECT value, expires_at FROM kv_store WHERE ns = ?1 AND key = ?2 ORDER BY part")
        .bind(ns, key)
        .all();
      let raw = null;
      if (results.length) {
        if (alive(results[0])) raw = results.map(r => r.value).join("");
      } else if (legacy) {
        raw = await legacy.get(key);
      }
      if (raw == null) return null;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    // get() for many keys in one query per MAX_PARAMS - 1 keys (the namespace takes one).
    // useLegacy picks which never-written keys still fall back to the legacy KV namespace.
    async getMany(keys, useLegacy = () => true) {
      const found = new Map();
      for (let i = 0; i < keys.length; i += MAX_PARAMS - 1) {
        const chunk = keys.slice(i, i + MAX_PARAMS - 1);
        const { results = [] } = await db
          .prepare("SELECT key, value, expires_at FROM kv_store WHERE ns = ?1 AND key IN (" +
            chunk.map((_, n) => "?" + (n + 2)).join(", ") + ") ORDER BY key, part")
          .bind(ns, ...chunk)
          .all();
        for (const row of results) {
          if (!found.has(row.key)) found.set(row.key, []);
          found.get(row.key).push(row);
        }
      }
      return Promise.all(keys.map(async key => {
        const rows = found.get(key);
        if (rows) return alive(rows[0]) ? rows.map(r => r.value).join("") : null;
        return legacy && useLegacy(key) ? (await legacy.get(key)) ?? null : null;
      }));
    },
    async put(key, value, options = {}) {
      const text = String(value);
      const ttl = Number(options?.expirationTtl) || 0;
      const expires = ttl > 0 ? now() + ttl * 1000 : null;
      const meta = options?.metadata === undefined ? null : JSON.stringify(options.metadata);
      const parts = [];
      for (let i = 0; i === 0 || i < text.length; i += CHUNK) parts.push(text.slice(i, i + CHUNK));
      const stmts = [db.prepare("DELETE FROM kv_store WHERE ns = ?1 AND key = ?2").bind(ns, key)];
      parts.forEach((part, i) => stmts.push(db
        .prepare("INSERT INTO kv_store (ns, key, part, value, metadata, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
        .bind(ns, key, i, part, i ? null : meta, expires)));
      // Expired rows are swept now and then, like KV expiry.
      if (random() < SWEEP_RATE) {
        stmts.push(db.prepare("DELETE FROM kv_store WHERE expires_at IS NOT NULL AND expires_at <= ?1").bind(now()));
      }
      await db.batch(stmts);
    },
    async delete(key) {
      const stmts = [db.prepare("DELETE FROM kv_store WHERE ns = ?1 AND key = ?2").bind(ns, key)];
      if (legacy) {
        stmts.push(db
          .prepare("INSERT INTO kv_store (ns, key, part, value, metadata, expires_at) VALUES (?1, ?2, 0, NULL, NULL, NULL)")
          .bind(ns, key));
      }
      await db.batch(stmts);
    },
    // Lists D1 keys only; list-based data must be copied over once (scripts/kv_to_d1.py).
    async list({ prefix = "", cursor = null, limit = 1000 } = {}) {
      const { results = [] } = await db
        .prepare(
          "SELECT key, metadata, expires_at FROM kv_store WHERE ns = ?1 AND part = 0 AND value IS NOT NULL" +
          " AND key >= ?2 AND key < ?3 AND key > ?4 AND (expires_at IS NULL OR expires_at > ?5) ORDER BY key LIMIT ?6")
        .bind(ns, prefix, prefixEnd(prefix), cursor || "", now(), limit)
        .all();
      const keys = results.map(r => {
        const out = { name: r.key };
        if (r.metadata != null) out.metadata = JSON.parse(r.metadata);
        if (r.expires_at) out.expiration = Math.floor(r.expires_at / 1000);
        return out;
      });
      const complete = results.length < limit;
      return complete ? { keys, list_complete: true } : { keys, list_complete: false, cursor: results.at(-1).key };
    },
  };
}
