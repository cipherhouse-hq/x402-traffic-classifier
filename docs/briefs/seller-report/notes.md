Statement first. A shared time axis lets the seller see whether a striking shift rests on a handful of payments. Use the existing site palette, rules and figures. Keep the chart pair as the focal object. A grid of cards would separate the two readings and a table-first layout would hide the trend.

    address / copy                         print
    window / generated UTC / method
    computed finding
    stacked area                           labels
    daily bars on the same dates
    funding strip                          four rows
    scope and method
    --- page ---
    date | payments | class shares

At 390 stack labels and funding rows. Keep controls outside print. No literal paper, lock, decorative seal or fabricated example.

## Preview evidence and limits

Snapshot 373d6e4 was generated on 2026-12-12 at 13:15 UTC. The checked-in report subset uses that CI run’s payer classes and seller totals joined to existing cached settlement timestamps. Only ranks 6, 12, 17 and 21 matched all class totals, payment totals and distinct payer counts. No classifier was run. Future refreshes build the file directly from the same indexer pass as sellers.json and replace this subset. The address window spans first through last sampled payment inclusive. Gaps mean zero sampled payments.

Funding coverage counts distinct payers with a completed incoming lookup or a seller-specific funding link. An empty completed lookup counts as Other. Absent lookups count as Not traced. Below 20% payer coverage, only the coverage sentence appears. The bar and table weight sources by payment count. The cached trace can cover a different period from the sampled payments. It does not trace individual funds.

Direct and one-intermediary operator links must match the reported payTo. A shared third-party funder alone does not establish seller funding. The existing tagged bridge takes priority over exchange heuristics. Exchange includes two tagged addresses plus first-hop funders with nonce at least 50,000, over 20 unrelated funded payers, or over 500 recipients. This can include routers and distributors. See src/seller_reports.py for label sources.

The 28-day Nov 13 through Dec 10 preview has 14 payers. Five were checked, including three without an observed incoming transfer. Their 39 payments fall under Other. Nine high-nonce payers were skipped and account for 59 payments. No seller link or tagged source matched. No daily class count changed.

The preview URL accepts no real proof. Click the action to simulate payment. Add ?mock=failed before loading lookup for a failed attempt followed by retry, or ?mock=waiting to hold the progress line. The mock receipt and link are deterministic for the snapshot and have no value as credentials. Keep the immutable deployment link for review. The branch alias can change.

The preview skips production KV. An optional separate REPORT_PREVIEW_KV binding supports isolated funnel tests. Production uses METRICS_KV. The rolling 30 UTC days are grouped by source and traffic type. Report views require the offer to enter the viewport.

Before any real checkout, connect a trusted receipt source and wallet flow, provision atomic claim storage and persistent private report snapshots with unguessable links, and verify retention and replay handling. The production handler stays closed. Recheck the focus list, hold status and dated owner approval first.
