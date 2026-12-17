# Cadence + fleet preview (flag `CADENCE_FLEET_RULE`, default off)

Status: preview branch `cadence-fleet-preview` only. The live class, copy and data do not change unless
`CADENCE_FLEET_RULE=1` is set for an indexer run; CI does not set it. Code: `src/cadence_fleet.py`,
hook in `src/indexer.py` (gated), tests in `tests/test_cadence_fleet.py`.

## Why

The sample is 1% of time (500 s windows, 2 a day at rotating UTC hours). A payer-seller pair shows about
one payment per window, so a sampled gap CV measures the window schedule (12 h / 15 h / 96 h), not the
payer. The new test reads the pair's full-chain history instead.

## 1. Robust cadence test (per payer -> seller pair, every block in the 30-day window)

| Check | Threshold |
|---|---|
| payments | >= 24 |
| span | >= 3 days |
| near-identical amount | >= 95% of payments within 1% of the modal amount |
| schedule, not burst | median gap >= 300 s |
| gaps around the median | >= 60% of gaps within +/-20% of the median gap |
| spread | IQR / median gap <= 0.25 |

Median and IQR ignore downtime gaps, which inflate a plain CV (a real hourly payer has gap CV ~1.1 on
the full chain because of a few long pauses).

## 2. Fleet rule

A fleet is >= 20 wallets that share one first-hop funder, pay the same seller the same modal amount and
each pass the cadence test on that pair with a median gap within +/-20% of the fleet median.

Custodial funders: facilitator, exchange and bridge funders never define a fleet, because they fund
unrelated end users. A custodial or router funder (high nonce or high fan-out, such as 0x3dd6) may
define one. Under the existing method a custodial funder is a confound and is never evidence on its
own. Here it is only the grouping key. The evidence is the conjunction of the same seller, the same
amount and the same fixed schedule, verified per wallet on the full chain. A shared funder of that
kind is how a hosted agent platform provisions wallets, so excluding it would hide exactly the pattern
this rule is for.

Class mapping: script. The method doc defines script as mechanical cadence, a fixed micro-amount and
single-endpoint repetition. Agents show bursty, task-driven, multi-resource use. Hundreds of wallets
running the same hourly $0.02 job share their "agent" signals too (2 payTo, dependent-call bursts), so
those signals reflect one program's template rather than per-wallet decisions. A new bucket would change
the taxonomy, every share denominator and visible copy, so it is not used.

Scope of moves: only agent or human payers move to script. operator_test is checked first and
insufficient_data is the sample gate; neither changes. A payer outside any fleet moves only when its
cadence-passing pair holds >= 50% of its sampled payments. A scheduled job inside a multi-seller payer
is annotated, not moved.

## Cost

The pipeline fetches USDC Transfer logs (topic from = payer list, to = seller) for candidate pairs over
the 30-day window in 48k-block chunks. The offline run used about 700 eth_getLogs calls on public RPC, one
at a time, at $0.
