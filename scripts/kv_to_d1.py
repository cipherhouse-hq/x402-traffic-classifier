"""One-time copy of list-based KV metrics (report:* and ref:* events) into the D1 kv_store.

Counters and scan state need no copy: src/d1-store.mjs reads KV for keys D1 has never seen.
Events are read with a KV list, which the D1 store answers from D1 only, so they are copied here.
INSERT OR IGNORE keeps the copy idempotent.

Usage: python scripts/kv_to_d1.py <kv-namespace-id> <d1-database-name> [--apply]
"""
import json
import subprocess
import sys
import tempfile

PREFIXES = ("report:", "ref:")


def wrangler(*args):
    out = subprocess.run(["npx", "wrangler", *args], capture_output=True, text=True, shell=sys.platform == "win32", check=True)
    return out.stdout


def sql_text(value):
    return "NULL" if value is None else "'" + str(value).replace("'", "''") + "'"


def main():
    namespace, database = sys.argv[1], sys.argv[2]
    rows = []
    for prefix in PREFIXES:
        keys = json.loads(wrangler("kv", "key", "list", "--namespace-id", namespace, "--prefix", prefix, "--remote"))
        for k in keys:
            meta = k.get("metadata")
            expires = k.get("expiration")
            rows.append(
                "INSERT OR IGNORE INTO kv_store (ns, key, part, value, metadata, expires_at) VALUES ('metrics', %s, 0, '1', %s, %s);"
                % (sql_text(k["name"]), sql_text(None if meta is None else json.dumps(meta, separators=(",", ":"))),
                   "NULL" if not expires else int(expires) * 1000))
        print(prefix, len(keys), "keys")
    if "--apply" not in sys.argv:
        print("dry run:", len(rows), "rows")
        return
    with tempfile.NamedTemporaryFile("w", suffix=".sql", delete=False, encoding="utf-8") as f:
        f.write("\n".join(rows) + "\n")
    print(wrangler("d1", "execute", database, "--remote", "--yes", "--file", f.name)[-400:])


if __name__ == "__main__":
    main()
