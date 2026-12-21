import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
// Minimal D1 stand-in on node:sqlite: prepare/bind/all/first/run and transactional batch.
export function fakeD1() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(readFileSync(new URL("../scripts/kv-store.sql", import.meta.url), "utf8"));
  sql.exec(readFileSync(new URL("../scripts/report-claims.sql", import.meta.url), "utf8"));
  let writes = 0, queries = 0;
  const stmt = (text, args = []) => ({
    text, args,
    bind: (...a) => stmt(text, a),
    async all() { queries++; return { results: sql.prepare(text).all(...args) }; },
    async first() { queries++; return sql.prepare(text).get(...args) ?? null; },
    async run() { queries++; const { changes } = sql.prepare(text).run(...args); writes += changes; return { success: true, meta: { changes } }; },
  });
  return {
    prepare: text => stmt(text),
    async batch(list) {
      // Synchronous like D1: no other statement can interleave inside the transaction.
      queries += list.length;
      sql.exec("BEGIN");
      try {
        for (const s of list) writes += Number(sql.prepare(s.text).run(...s.args).changes);
        sql.exec("COMMIT");
      } catch (e) { sql.exec("ROLLBACK"); throw e; }
    },
    get queries() { return queries; },
    get writes() { return writes; },
    sql,
  };
}
