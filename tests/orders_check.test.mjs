import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { main, readOptions, chainReader } from "../scripts/orders-check.mjs";
import { fakeD1 } from "./fake-d1.mjs";
import { terms } from "../src/report-payment.mjs";
import { TOPIC_TRANSFER, TOPIC_AUTHORIZATION_USED } from "../public/lookup/settlements.js";

const payer = "0x" + "12".repeat(20), tx = "0x" + "ab".repeat(32);
const secret = "test-RPC-secret";
const hex = n => "0x" + n.toString(16);
const word = n => "0x" + BigInt(n).toString(16).padStart(64, "0");
const auth = n => createHash("sha256").update(payer + ":" + word(n)).digest("hex");
const now = Math.floor(Date.now() / 1000), since = (now - 20) * 1000;
const args = ["--since", new Date(since).toISOString(), "--rpc", "https://rpc.invalid/" + secret];
const report = "verified:2.1.0:fixture:1:12960000";

function fixture(t) {
  const { sql } = fakeD1();
  t.after(() => sql.close());
  const logs = [], methods = [], queries = [];
  const f = { logs, methods, queries, sql, asset: terms.asset, receiver: terms.payTo, chainId: 8453, head: now };
  // Five blocks per second, with the first block of the requested second at 900.
  f.transfer = (n, { amount = 1000000, receiver = f.receiver, block = 900, plain = false } = {}) => {
    const common = { address: f.asset, blockNumber: hex(block), transactionHash: tx, removed: false };
    if (!plain) logs.push({ ...common, logIndex: hex(n * 2), topics: [TOPIC_AUTHORIZATION_USED, word(payer), word(n)] });
    logs.push({ ...common, logIndex: hex(n * 2 + 1), topics: [TOPIC_TRANSFER, word(payer), word(receiver)], data: word(amount) });
  };
  f.order = (n, { key = tx + ":" + (n * 2 + 1), claimed = key, id = report, settled = since, broadcast = tx,
    legacy = false, snapshot = "encrypted" } = {}) => {
    const data = legacy ? {} : { v: 2, settleAt: settled, txHash: broadcast, report: "encrypted" };
    sql.prepare("INSERT INTO report_orders VALUES(?,?,?,?,?)").run(auth(n), id, "token" + n, key, JSON.stringify(data));
    if (claimed) sql.prepare("INSERT INTO report_claims VALUES(?,?,?,?,?)").run(claimed, id, auth(n), "token" + n, snapshot);
  };
  f.fetchFn = async (url, init) => {
    assert.equal(init.method, "POST");
    assert.deepEqual(Object.keys(init.headers).sort(), ["Content-Type", "User-Agent"]);
    const { method, params, id } = JSON.parse(init.body);
    methods.push(method);
    let result;
    if (method === "eth_chainId") result = hex(f.chainId);
    else if (method === "eth_getBlockByNumber") {
      const n = params[0] === "latest" ? 1000 : Number(params[0]);
      result = { number: hex(n), timestamp: hex(f.head + Math.floor((n - 1000) / 5)) };
    } else if (method === "eth_getLogs") {
      const { fromBlock, toBlock, topics, address } = params[0];
      assert.deepEqual(topics, [TOPIC_TRANSFER, null, word(f.receiver)]);
      assert.equal(address, f.asset);
      result = logs.filter(l => l.topics[0] === TOPIC_TRANSFER && Number(l.blockNumber) >= Number(fromBlock) &&
        Number(l.blockNumber) <= Number(toBlock));
    } else if (method === "eth_getTransactionReceipt") {
      result = { status: "0x1", transactionHash: tx, blockNumber: hex(900), logs };
    } else assert.fail(method);
    return Response.json({ jsonrpc: "2.0", id, result });
  };
  f.run = (_, argv, opts) => {
    const query = argv.at(-1);
    assert.equal(opts.shell, undefined);
    assert.match(query, /^SELECT /);
    assert.doesNotMatch(query, /;|\b(?:INSERT|UPDATE|DELETE|DROP|ALTER)\b/i);
    queries.push(query);
    return JSON.stringify([{ success: true, results: sql.prepare(query).all() }]);
  };
  f.check = async (extra = []) => {
    let output;
    const code = await main([...args, ...extra], { ...f, log: text => { output = text; } });
    for (const value of [payer, word(payer), terms.payTo, secret, "encrypted", "token1"]) assert.ok(!output.includes(value));
    return { code, output };
  };
  return f;
}

test("empty chain still checks D1 and produces stable precheck counts", async t => {
  const f = fixture(t);
  assert.deepEqual(await f.check(), { code: 0, output: "transfers: 0\ndelivered: 0\nundelivered: 0\nunknown: 0" });
  assert.equal(f.queries.length, 1);
});

test("two authorizations in one transaction, one receipt, distinct delivery keys", async t => {
  const f = fixture(t);
  for (const n of [1, 2]) { f.transfer(n); f.order(n); }
  const { code, output } = await f.check(["--log-blocks", "50"]);
  assert.equal(code, 0);
  assert.match(output, /^transfers: 2\ndelivered: 2\nundelivered: 0\nunknown: 0$/);
  assert.equal(f.methods.filter(x => x === "eth_getTransactionReceipt").length, 1);
});

test("lost facilitator answer and missing claim are undelivered once, even with no stored hash", async t => {
  const f = fixture(t);
  f.transfer(1); f.order(1, { key: null, broadcast: null });
  f.transfer(2); f.order(2, { claimed: null });
  const { code, output } = await f.check();
  assert.equal(code, 1);
  assert.ok(output.includes("undelivered: 2\nunknown: 0"));
  assert.ok(output.includes("missing-claim " + tx + " " + new Date(since).toISOString()));
});

test("unattributed shared-receiver payments require review without claiming seller attribution", async t => {
  const f = fixture(t);
  f.transfer(1, { plain: true }); f.transfer(2);
  const { code, output } = await f.check();
  assert.equal(code, 1);
  assert.match(output, /undelivered: 0\nunknown: 2\nunattributed/);
});

test("wrong log index, wrong authorization sender and mismatched snapshot cannot prove delivery", async t => {
  const f = fixture(t);
  f.transfer(1); f.order(1, { key: tx + ":17" });
  f.transfer(2); f.order(2, { snapshot: "wrong" });
  f.transfer(3); f.order(3);
  f.logs.at(-2).topics[1] = word(999);
  const { code, output } = await f.check();
  assert.equal(code, 1);
  assert.match(output, /delivered: 0\nundelivered: 0\nunknown: 3/);
  for (const status of ["conflict", "inconsistent-claim", "unattributed"]) assert.ok(output.includes(status));
});

test("pending orders without chain transfers include only attempts since cutoff", async t => {
  const f = fixture(t);
  f.order(1, { key: null, broadcast: null });
  f.order(2, { key: null, settled: since - 1 });
  f.order(3, { key: null, settled: 0 });
  f.order(4, { key: null });
  const { code, output } = await f.check();
  assert.equal(code, 1);
  assert.match(output, /^transfers: 0\ndelivered: 0\nundelivered: 0\nunknown: 2\npending/);
  assert.ok(output.includes("pending " + tx));
});

test("filter exact amount, receiver, block time and literal report_id prefix", async t => {
  const f = fixture(t);
  f.transfer(1, { amount: 999999 }); f.transfer(2, { amount: 1000001 });
  f.transfer(3, { receiver: payer }); f.transfer(4, { block: 899 });
  f.transfer(5); f.order(5, { id: "preview:" + report, claimed: null });
  f.transfer(6); f.order(6);
  const { code, output } = await f.check(["--prefix", "verified:"]);
  assert.equal(code, 0);
  assert.match(output, /^transfers: 1\ndelivered: 1/);
});

test("legacy bare hash is allowed only for legacy snapshots with matching authorization", async t => {
  const f = fixture(t);
  f.transfer(1); f.order(1, { key: tx, legacy: true, snapshot: "{}" });
  assert.equal((await f.check()).code, 0);
  f.sql.prepare("UPDATE report_claims SET snapshot = ?").run("different");
  assert.equal((await f.check()).code, 1);
  f.sql.prepare("UPDATE report_orders SET snapshot = ?").run(JSON.stringify({ v: 2 }));
  assert.equal((await f.check()).code, 1);
});

test("testnet requires its own receiver and database and checks the chain id", async t => {
  const f = fixture(t);
  const extra = ["--network", "base-sepolia", "--receiver", payer, "--db", "preview", "--amount", "75"];
  assert.throws(() => readOptions([...args, "--network", "base-sepolia"]));
  assert.equal((await f.check(extra)).code, 2);
  f.chainId = 84532; f.receiver = payer; f.asset = readOptions([...args, ...extra]).asset;
  f.transfer(1, { amount: 75 }); f.order(1);
  assert.equal((await f.check(extra)).code, 0);
});

test("D1 failures are not empty success and do not leak raw errors", async t => {
  const f = fixture(t);
  for (const run of [() => { throw Error(payer + secret); }, () => "[]", () => '[{"success":false,"results":[]}]']) {
    f.run = run;
    assert.deepEqual(await f.check(), { code: 2, output: "Not checked: D1 unavailable or invalid" });
  }
});

test("RPC failures, missing receipts, stale head and malformed results exit 2", async t => {
  const f = fixture(t);
  f.head -= 1200;
  assert.equal((await f.check()).code, 2);
  f.head = now;
  f.transfer(1);
  const good = f.fetchFn;
  for (const fn of [async () => { throw Error(secret + payer); }, async () => new Response("", { status: 429 }),
    async () => Response.json({ id: 1, error: { message: secret } }),
    async (url, init) => JSON.parse(init.body).method === "eth_getTransactionReceipt" ?
      Response.json({ id: 1, result: null }) : good(url, init)]) {
    f.fetchFn = fn;
    assert.deepEqual(await f.check(), { code: 2, output: "Not checked: RPC unavailable or invalid" });
  }
  assert.equal(f.queries.length, 0);
});

test("reject unsafe options and unsupported chain methods before any I/O", async t => {
  const f = fixture(t);
  for (const option of [["--prefix", "';DROP"], ["--db", "x;whoami"], ["--db", "--help"], ["--amount", "-1"], ["--network", "other"]])
    assert.equal((await f.check(option)).code, 2);
  await assert.rejects(chainReader("https://invalid.test", f.fetchFn)("eth_sendRawTransaction", []));
  assert.equal(f.methods.length, 0);
});
