# B02 synthetic integration evidence

Run from the repository root after `npm ci`, `npm run lint` and `npm run build`:

```sh
npm run test:integration:b02
```

Required environment:
- `PMS_C02_TEST_ADMIN_URL`: privileged administrator URL for a freshly created loopback PostgreSQL 17 database named `pms_c01_*`, `pms_c02_*`, `pms_c03_*` or `pms_c04_*`. Each test creates and drops its own synthetic database and limited runtime roles. Never point it at a hotel or historical data store.
- `PMS_C01_CHROMIUM_BINARY`: optional installed Chromium binary; otherwise Playwright's installed Chromium is used.
- `PMS_B02_OLD_API_ENTRYPOINT`: built API pinned to `c04ae7f9cb510bf99970226b2ca5ba9a5f5edf4e` (0015).
- `PMS_B02_LEGACY_API_ENTRYPOINT`: built API pinned to `2cac27cd589a7b896d4a290a2b35565bff3b8737` (0014). The old `PMS_B01_OLD_API_ENTRYPOINT` is an explicit compatibility alias.
- `PMS_B02_EVIDENCE_DIR`: separate output directory for JSON manifests, actual screenshots and business evidence.
- `PMS_B02_CANDIDATE_SHA`: locked candidate commit for CI manifest binding.

The suite uses PostgreSQL transactions, two actual API processes and Chromium. The main fixture provisions two tenants/three properties and employees through official provisioning and invitation/claim entry points. Upgrade cases preserve the existing historical fixture and start genuine pinned old API processes rather than synthesizing an old booking in current storage.

Evidence distinguishes real business requests from `messages.test.mjs`, which **only** injects read-only error responses to check Chinese presentation; it does not prove the corresponding backend refusal. Actual guard/rollback/refund tests live in the other test files. No payment provider, guest records or production endpoint is involved.

Coverage:
- Free versus explicitly recalculated room moves, posted-night preservation, zero manual allowance consumption and preserved historical usage, independent cleaning IDs.
- Read-only/stale quotes, lock consent, unavailable/dirty/maintenance targets, opposite-type concurrent requests, transaction rollback and original-operation replay.
- Continuous confirmed rescheduling; new-night-only extension; fragmented inventory and shortening refusal; controlled overstay price preservation.
- Four explicit deposit dispositions for both cancellation and no-show; permanent terminal states, original-channel capacity, integer cents, date gate, races and full-table rollback.
- Linked original-transaction refunds, retained member identity, current member balances and subsequent group collections/settlements.
- 1440/1024/390 actual workbench actions, explicit identity/quote confirmation, one-fen mismatch refusal and housekeeping denial. A real interrupted-response move verifies persistent original-command recovery after reload without a duplicate move or cleaning task.
- 0015→0016 write fencing and genuine old receipt recovery; 0014 unpriced hourly deposit-only termination with an explicit unknown-price UI.

Not verified by this suite: a hotel's Windows hardware, physical receipt printer, historical SQLite migration, real payments, production deployment or a customer pilot. Existing C07/C08 normal-close investigations remain open; historical fixture cleanup is not evidence that the shutdown issue has been repaired.

The existing B01 suite remains a current-code/0015-schema compatibility regression with its original version assertion. `b01-at-0016.test.mjs` separately exercises actual 0016 zero-weight hourly conversion, cumulative manual allowance and ordinary configured conversion. `pricing-preservation.test.mjs` checks immutable zero-weight snapshots after free moves, append-only extension prices, exact later manual increments and pre-commit negative-night rejection. These are distinct evidence scopes.
