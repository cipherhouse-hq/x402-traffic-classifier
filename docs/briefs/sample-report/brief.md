# Seller report preview

Base sellers can inspect a real statement before deciding whether to spend 1 USDC. Reuse the paid report, type, colors and charts. Clearly distinguish the sampled block window from a live scan. Keep only aggregate fields and the recipient address.

Built by scripts/build_sample_report.py from public/data/sellers.json and data/seller_reports.json of one refresh (currently 2026-12-16T09:04Z, rank 7). First and last are Unix seconds from first_seen and last_seen. The 12-12 snapshot labelled its 24 classified payers agent; on 12-14 their 2026-11-14 payments to a second payTo left the rolling 30-day window and Method v2 scores them script. Rebuild the sample and og.png whenever tests/sample_report.test.mjs reports a class mismatch.

Check the report at 1440 and 390, including table scrolling, copy, snapshot dates, and the form. Measure sample views and successful tagged lookup landings separately from paid report views. Preview only pending dated owner approval.

## Designer review evidence

The designer screenshots show the preview alias at deployment 9de74ce7, code 9751e19. The paid-report-chart screenshots exercise the same build through the local /report handler with a synthetic 21-day aggregate and an in-memory preview store. They cover rendering only. No paid customer report or payment was used.

Ego Lite measured both axis label gaps at 8 px, desktop heading and funding table tops at the same height, and the mobile legend 32 px below the chart. Both widths use tabular, right-aligned numeric cells and scoped headers. On mobile the appendix scrolls within its container with the date column pinned.
