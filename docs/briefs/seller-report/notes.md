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

Funding is payment-weighted. The cached incoming USDC trace can cover a different period from the sampled payments. It does not trace individual funds. Direct payTo funding, two exchange addresses and one bridge address are recognised. Unobserved, ambiguous and mixed sources stay in Other. All four preview sellers fall entirely in Other. See src/seller_reports.py for the public label sources.

The preview URL accepts no real proof. Click the action to simulate payment. Add ?mock=failed before loading lookup for a failed attempt followed by retry, or ?mock=waiting to hold the progress line. The mock receipt and link are deterministic for the snapshot and have no value as credentials. Keep the immutable deployment link for review. The branch alias can change.

The preview skips production KV. An optional separate REPORT_PREVIEW_KV binding supports isolated funnel tests. Production uses METRICS_KV. The rolling 30 UTC days are grouped by source and traffic type. Report views require the offer to enter the viewport.

Before any real checkout, connect a trusted receipt source and wallet flow, provision atomic claim storage and persistent private report snapshots with unguessable links, and verify retention and replay handling. The production handler stays closed. Recheck the focus list, hold status and dated owner approval first.
