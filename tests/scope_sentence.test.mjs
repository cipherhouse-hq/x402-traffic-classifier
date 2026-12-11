import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

const EXPECTED_SCOPE_SENTENCE =
  "Classification and ranking cover Base native USDC payments settled through EIP-3009 (transferWithAuthorization or receiveWithAuthorization) by the listed facilitators; the payer is the USDC sender (Transfer.from / authorizer), not the facilitator that submits the transaction. Not counted yet: x402 v2 Permit2 payments, settlements under the usage-based <code>upto</code> scheme, and other tokens. A seller moving to those rails shows here as lower volume, not necessarily lower sales.";

test("overview (/) and /sellers/ render the exact ingestion scope sentence", () => {
  for (const relPath of [
    ["public", "index.html"],
    ["public", "sellers", "index.html"],
  ]) {
    const html = fs.readFileSync(path.join(root, ...relPath), "utf8");
    const match = html.match(/<p id="methodScopeText">([\s\S]*?)<\/p>/);
    assert.ok(match, `methodScopeText element missing from ${relPath.join("/")}`);
    assert.equal(match[1], EXPECTED_SCOPE_SENTENCE);
  }
});
