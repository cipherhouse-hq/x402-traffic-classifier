// node scripts/orders-check.mjs --since 2026-12-19T06:36:00Z
// Optional: --network base|base-sepolia --receiver 0x... --amount 1000000 (base units)
// --db cipherhouse-seller-claims --rpc https://... --prefix verified: --log-blocks 49000
// Read-only. Exit 0 clean, 1 needs review, 2 incomplete check. No payer or recovery data in output.
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { terms, digest } from "../src/report-payment.mjs";
import { TOPIC_TRANSFER, TOPIC_AUTHORIZATION_USED } from "../public/lookup/settlements.js";

const networks = {
  base: { id: 8453, asset: terms.asset, rpc: "https://base-rpc.publicnode.com" },
  "base-sepolia": { id: 84532, asset: "0x036cbd53842c5426634e7929541ec2318f3dcf7e", rpc: "https://base-sepolia-rpc.publicnode.com" },
};
const hash = /^0x[0-9a-f]{64}$/;
const lower = x => String(x ?? "").toLowerCase();
const hex = n => "0x" + n.toString(16);
const topic = a => "0x" + a.slice(2).padStart(64, "0");
function requireValue(ok) {
  if (!ok) throw new Error("Invalid or incomplete data");
}
function number(value) {
  requireValue(/^0x[0-9a-f]+$/i.test(value) && Number.isSafeInteger(Number(value)));
  return Number(value);
}

export function readOptions(args, now = Date.now()) {
  const names = ["since", "network", "rpc", "receiver", "amount", "db", "prefix", "log-blocks"];
  const { values: v } = parseArgs({ args, options: Object.fromEntries(names.map(name => [name, { type: "string" }])) });
  const network = v.network ?? "base";
  requireValue(Object.hasOwn(networks, network));
  const cfg = networks[network], since = Date.parse(v.since);
  requireValue(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(v.since) &&
    Number.isFinite(since) && since < now);
  if (network === "base-sepolia") requireValue(v.receiver && v.db);
  const receiver = lower(v.receiver ?? terms.payTo), amount = v.amount ?? terms.amount;
  const db = v.db ?? "cipherhouse-seller-claims", prefix = v.prefix ?? "";
  const rpc = new URL(v.rpc ?? cfg.rpc), logBlocks = Number(v["log-blocks"] ?? 49000);
  requireValue(/^0x[0-9a-f]{40}$/.test(receiver) && /^[1-9]\d{0,77}$/.test(amount) && BigInt(amount) < 2n ** 256n);
  requireValue(/^\w[\w-]*$/.test(db) && /^[\w:.-]*$/.test(prefix) && Number.isSafeInteger(logBlocks) && logBlocks > 0 && logBlocks <= 50000);
  requireValue(rpc.protocol === "https:" || (rpc.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(rpc.hostname)));
  return { ...cfg, receiver, amount: BigInt(amount), db, prefix, rpc: rpc.href, since, now, logBlocks };
}

export function chainReader(url, fetchFn = fetch) {
  const allowed = new Set(["eth_chainId", "eth_getBlockByNumber", "eth_getLogs", "eth_getTransactionReceipt"]);
  return async (method, params) => {
    requireValue(allowed.has(method));
    const res = await fetchFn(url, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000),
      headers: { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    requireValue(res.ok);
    const body = await res.json();
    requireValue(body?.id === 1 && !body.error && body.result != null);
    return body.result;
  };
}

// Keep the query constant. No tokens, encrypted snapshots, or user-supplied SQL leave D1.
// v2 uses tx:logIndex. Pre-v2 claims used the hash alone and a plaintext report snapshot.
const SQL = [
  "SELECT o.authorization_id AS id, o.report_id AS report, o.tx_hash AS linked, c.tx_hash AS claimed,",
  "json_extract(o.snapshot, '$.v') AS version, json_extract(o.snapshot, '$.settleAt') AS settled,",
  "json_extract(o.snapshot, '$.txHash') AS broadcast,",
  "CASE WHEN c.report_id = o.report_id AND length(c.snapshot) > 0 AND",
  "((json_extract(o.snapshot, '$.v') IS NULL AND c.snapshot = o.snapshot) OR",
  "(json_extract(o.snapshot, '$.v') = 2 AND c.token = o.recovery AND c.snapshot = json_extract(o.snapshot, '$.report')))",
  "THEN 1 ELSE 0 END AS complete FROM report_orders o",
  "LEFT JOIN report_claims c ON c.authorization_id = o.authorization_id",
].join(" ");

export function d1Reader(db, run = execFileSync) {
  requireValue(/^\w[\w-]*$/.test(db));
  return () => {
    // Avoid a shell on Windows. Use the cached Wrangler CLI and never install from the network.
    const windows = process.platform === "win32";
    const args = windows ? [join(dirname(process.execPath), "node_modules/npm/bin/npx-cli.js")] : [];
    args.push("--offline", "--yes", "wrangler@4", "d1", "execute", db, "--remote", "--json", "--command", SQL);
    const output = run(windows ? process.execPath : "npx", args, {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60000, maxBuffer: 32 << 20,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    });
    const answers = JSON.parse(output);
    requireValue(answers.length === 1 && answers[0].success === true && Array.isArray(answers[0].results));
    return answers[0].results;
  };
}

async function readTransfers(chain, { id, asset, receiver, amount, since, now, logBlocks }) {
  requireValue(number(await chain("eth_chainId", [])) === id);
  async function block(tag) {
    const b = await chain("eth_getBlockByNumber", [tag, false]);
    const n = number(b.number), at = number(b.timestamp) * 1000;
    requireValue((tag === "latest" || n === Number(tag)) && at > 0 && at <= now + 600000);
    return { n, at };
  }
  const head = await block("latest");
  requireValue(head.at >= now - 600000 && head.at >= since);
  // Start near the requested time to avoid older, archive-only blocks. The estimate
  // only chooses a probe. Verify a strict lower bound (several blocks share a second)
  // and filter the small overlap by timestamp below.
  let span = Math.ceil((head.at - since) / 200) + 300;
  let lo = 0, hi = head.n;
  while (span < head.n) {
    const probe = await block(hex(head.n - span));
    if (probe.at < since) {
      lo = probe.n + 1;
      if (since - probe.at <= 60000) hi = lo;
      break;
    }
    hi = probe.n;
    span *= 2;
  }
  while (hi - lo > 3000) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await block(hex(mid))).at < since) lo = mid + 1;
    else hi = mid;
  }
  const transfers = new Map(), receipts = new Map(), times = new Map();
  for (let start = lo; start <= head.n; start += logBlocks) {
    const end = Math.min(start + logBlocks - 1, head.n);
    const logs = await chain("eth_getLogs", [{ address: asset, fromBlock: hex(start), toBlock: hex(end),
      topics: [TOPIC_TRANSFER, null, topic(receiver)] }]);
    requireValue(Array.isArray(logs));
    for (const log of logs) {
      requireValue(!log.removed && Array.isArray(log.topics) && log.topics.length === 3 &&
        /^0x[0-9a-f]{40}$/.test(lower(log.address)) && log.topics.every(t => hash.test(lower(t))));
      if (lower(log.address) !== asset || lower(log.topics[0]) !== TOPIC_TRANSFER || lower(log.topics[2]) !== topic(receiver)) continue;
      requireValue(/^0x[0-9a-f]{1,64}$/i.test(log.data));
      if (BigInt(log.data) !== amount) continue;
      const tx = lower(log.transactionHash), index = number(log.logIndex), height = number(log.blockNumber);
      const key = tx + ":" + index, from = lower(log.topics[1]);
      requireValue(hash.test(tx) && /^0x0{24}[0-9a-f]{40}$/.test(from) && height >= start && height <= end);
      if (!times.has(height)) times.set(height, (await block(hex(height))).at);
      const at = times.get(height);
      requireValue(at <= head.at);
      if (at < since) continue;
      if (!receipts.has(tx)) receipts.set(tx, await chain("eth_getTransactionReceipt", [tx]));
      const receipt = receipts.get(tx);
      requireValue(receipt.status === "0x1" && lower(receipt.transactionHash) === tx &&
        number(receipt.blockNumber) === height && Array.isArray(receipt.logs));
      const own = receipt.logs.find(l => number(l.logIndex) === index);
      requireValue(own && !own.removed && lower(own.address) === asset && lower(own.data) === lower(log.data) &&
        lower(own.topics.join()) === lower(log.topics.join()));
      // Only the adjacent USDC AuthorizationUsed for this sender identifies a seller order.
      const used = receipt.logs.find(l => number(l.logIndex) === index - 1);
      let authorization;
      if (used && !used.removed && lower(used.address) === asset && lower(used.topics[0]) === TOPIC_AUTHORIZATION_USED &&
          lower(used.topics[1]) === from && hash.test(lower(used.topics[2]))) {
        authorization = await digest("0x" + from.slice(-40) + ":" + lower(used.topics[2]));
      }
      transfers.set(key, { key, tx, at, authorization });
    }
  }
  return [...transfers.values()];
}

// An exact-amount transfer alone cannot establish which product was bought.
// Unattributed transfers need review but never count as missing seller claims.
export async function checkOrders({ chain, select, ...cfg }) {
  const candidates = await readTransfers(chain, cfg);
  const rows = await select(), orders = new Map(), seen = new Set();
  for (const row of rows) {
    requireValue(/^[a-f0-9]{64}$/.test(row.id) && typeof row.report === "string" && !orders.has(row.id));
    orders.set(row.id, row);
  }
  const result = { transfers: 0, delivered: 0, undelivered: 0, unknown: 0, details: [] };
  function flag(status, tx, at) {
    result[status === "missing-claim" ? "undelivered" : "unknown"]++;
    result.details.push({ status, tx: hash.test(tx) ? tx : null, at });
  }
  for (const { key, tx, at, authorization } of candidates) {
    const row = orders.get(authorization);
    if (row && !row.report.startsWith(cfg.prefix)) continue;
    result.transfers++;
    if (!row) { flag("unattributed", tx, at); continue; }
    seen.add(row.id);
    const matches = v => v === key || (row.version == null && v === tx);
    if ((row.linked && !matches(row.linked)) || (row.claimed && !matches(row.claimed))) flag("conflict", tx, at);
    else if (!row.claimed) flag("missing-claim", tx, at);
    else if (!row.complete || !row.linked) flag("inconsistent-claim", tx, at);
    else result.delivered++;
  }
  for (const row of rows) {
    if (seen.has(row.id) || !row.report.startsWith(cfg.prefix) || row.claimed || !row.settled || row.settled < cfg.since) continue;
    requireValue(Number.isSafeInteger(row.settled));
    flag("pending", row.broadcast, row.settled);
  }
  return result;
}

export function printResult(result) {
  const lines = ["transfers", "delivered", "undelivered", "unknown"].map(k => k + ": " + result[k]);
  for (const { status, tx, at } of result.details) lines.push([status, tx, new Date(at).toISOString()].filter(Boolean).join(" "));
  return lines.join("\n");
}

export async function main(args, { fetchFn, run, log = console.log } = {}) {
  let source = "options";
  try {
    const cfg = readOptions(args);
    source = "RPC";
    const chain = chainReader(cfg.rpc, fetchFn), read = d1Reader(cfg.db, run);
    const result = await checkOrders({ ...cfg, chain, select: () => { source = "D1"; return read(); } });
    log(printResult(result));
    return result.unknown || result.undelivered ? 1 : 0;
  } catch {
    // RPC URLs, SQL output and exception text may contain credentials or wallet addresses.
    log("Not checked: " + source + " unavailable or invalid");
    return 2;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
