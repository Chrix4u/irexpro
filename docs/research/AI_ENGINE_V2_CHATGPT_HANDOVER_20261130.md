# V2 independent correction handover — 30 November 2026

Branch: `research/ai-engine-v2-signal-discovery-20261129`, PR #885.
Original z.ai checkpoint: `ece9955b28b85f90948820ca45dd89e2d9d875a8`.
This handover is research-only. The production V1 Champion, LIVE controls,
broker sessions, order authority and deployed runtime are unchanged.
V2 remains **NOT_RECOMMENDED**.

## Completed code and evidence

1. Original `ev-events-20261130.json` and `sig-ev-20261130.json` remain
   unchanged. New corrected candidate retains all 225 original event
   identities, corrects November 2022 PPI from Dec 13 to Dec 9 at 13:30 UTC.
   Official release: https://www.bls.gov/news.release/archives/ppi_12092022.htm .
   CPI on Dec 13 is independently confirmed:
   https://www.bls.gov/news.release/archives/cpi_12132022.htm .
   November 2 2022 FOMC at 18:00 UTC confirmed:
   https://www.federalreserve.gov/newsevents/pressreleases/monetary20221102a.htm .
   49/225 original records independently checked via release headers in
   this review (47 Fed via hosted audit, 2 BLS manually); 175 further BLS
   historical headers pending; 1 future FOMC
   meeting (Dec 9 2026) is outside the frozen fresh window. No statement
   that all 225 are verified.
2. Source-completeness defect: three actual November 2026 releases were
   omitted from the original ledger although fresh evaluation extends to
   Dec 1. Official headers: employment Nov 6
   https://www.bls.gov/news.release/archives/empsit_11062026.htm ;
   CPI Nov 10 https://www.bls.gov/news.release/archives/cpi_11102026.htm ;
   PPI Nov 13 https://www.bls.gov/news.release/archives/ppi_11132026.htm .
   Each was 08:30 ET (13:30 UTC). Do not silently append them after
   examining outcomes. Preserve the 225-record correction cohort for a
   same-design sensitivity run, with explicit omissions. An expanded
   complete-calendar study requires a separately committed amendment,
   frozen scope, and an independently audited release census.
3. `v2_ev_release_audit.py` parses official release headers, checks UTC
   conversion, source URLs, hashes and missing evidence; it is resumable,
   bounded and stops further requests to a host after 403/429/503.
   One-shot public GitHub Actions audit triggered at `808e19fe`.
   Hosted audit [run 46459672043](https://github.com/Chrix4u/irexpro/actions/runs/46459672043) completed: 47 MATCH, 1 OUTSIDE_WINDOW, 1 SOURCE_UNAVAILABLE, 176 HOST_ACCESS_DEFERRED. All 47 historical FOMC headers matched; the BLS host denied access. The verified public records are preserved in `runs/v2-sig-campaign-20261129/ev-public-header-audit-partial-20261130.json` (commit `601d3b44`). The complete audit remains blocked.
4. Corrected EV run uses a separate event list, cache and immutable
   result output. Requires a hash-bound complete release audit, distinguishes
   ledger rows from unique timestamps, in-window candidates and exclusions,
   and prevents reuse of caches from the original event ledger. Retains
   original features, numerical hypotheses, bootstrap seeds, windows
   and discovery thresholds. Original EV3 interval is conditional on a
   fixed baseline, not a fully paired uncertainty interval. Do not claim
   the original statistical results are corrected before a real rerun.
5. Exporter schema v5 now requires an explicit nonfuture settlement cutoff.
   Replay validates entry start, end, and settlement cutoff. Existing
   November freeze uses **2026-11-30T00:00:00Z**, matching the prior
   SQL regression and synthetic replay fixture; this is frozen before
   actual replay. Closed-after-cutoff entries are excluded by definition,
   not silently inferred as losses or wins. A later cutoff is a different
   cohort and needs a new pre-registration.
6. Aggregate gross/net agreement alone can no longer set certification.
   Complete costs, all selected rows eligible, complete fill evidence,
   private native account/position/entry and exit deal sets, timestamps,
   quantities, VWAP and signed component economics are checked. Private
   evidence matcher is implemented and tested. The optional
   `--broker-evidence-json PRIVATE_FILE` input must be an independently
   obtained normalized broker report, outside the checkout under a
   private operator-owned directory, mode 0600. Only SHA-256 and
   aggregate comparison status are exported; no native IDs or account
   identifiers appear in research artifacts. Source authenticity still
   requires independent operator verification: even exact matching with
   a supplied file is not cryptographic provenance. Automatic certification
   therefore remains fail-closed. Existing legacy schema-v5 manifests
   claiming certification from totals alone cannot pass that flag to
   replay results.
7. `v2_mi_stream.py` + regression tests provide bounded-memory
   microstructure feature extraction from one HistData ZIP/CSV at a time.
   Features: quote count, up/down/unchanged midpoint moves, quote imbalance,
   log return, realized variance, spread levels, gap and staleness measures.
   Fixed EST to UTC, bounded reorder, reject invalid quotes, discard
   uncertain source-edge minutes, no raw tick extraction or storage
   required. Availability is conservatively delayed until the next observed
   quote plus reorder allowance. These are quote features, not signed
   executed volume/order flow. No signal profitability tested.

## Resume in order

```bash
git fetch origin
git switch research/ai-engine-v2-signal-discovery-20261129
git pull --ff-only origin research/ai-engine-v2-signal-discovery-20261129
```

- [ ] Verify exact branch head and Research CI, including calendar audit
  parser tests, private native-deal tests, PostgreSQL tests and MI stream
  tests. Inspect one-shot public audit report. If source host refuses
  access, preserve partial report and resume through allowed official
  sources. No bypass of access restrictions and no invented hashes.
- [ ] Finish independent release-header audit and calendar census.
  Audit utility (research environment only):
  ```bash
  python3 apps/api/scripts/research/v2_ev_release_audit.py \
    --ledger runs/v2-sig-campaign-20261129/ev-events-corrected-candidate-20261130.json \
    --cache /home/z/my-project/data/ev-public-header-cache \
    --prior-report runs/v2-sig-campaign-20261129/ev-public-header-audit-partial-20261130.json \
    --out /home/z/my-project/data/ev-header-audit-new.json --max-downloads 20
  ```
  Repeat with a NEW output path, reusing cached public pages. A nonzero
  exit is incomplete evidence. Do not manually clear the pending marker.
  If another date differs, preserve audit, correct candidate in a new
  commit, bind a new audit report to the revised ledger bytes.
- [ ] Restore the exact original corpus vintage and frozen magnitude model
  on research storage. The operator context does not have z.ai's corpus
  archive or model cache. Verify corpus hashes; do not substitute a new
  vintage without disclosure. Only after complete independent headers and
  documented scope amendment:
  ```bash
  export IREXPRO_EV_CORRECTED=1
  export IREXPRO_EV_AUDIT_REPORT=/home/z/my-project/data/ev-header-audit-complete.json
  python3 apps/api/scripts/research/v2_sig_ev_run.py --phase events
  python3 apps/api/scripts/research/v2_sig_ev_run.py --phase ev3
  python3 apps/api/scripts/research/v2_sig_ev_run.py --phase eval
  ```
  Corrected result: `sig-ev-corrected-20261130.json`. Original immutable.
- [ ] Actual-DEMO replay: obtain full Pepperstone DEMO statement/native
  deal history for frozen entry window 2026-11-10T00:00Z through
  2026-11-29T22:30Z, closed by fixed settlement cutoff Nov 30 00:00Z.
  Today's partial broker statements do not cover this cohort. Export
  privately with complete costs and exact native fill evidence; do not
  fabricate independent totals from DB sums. Transfer only reviewed,
  pseudonymized CSV, manifest, hash sidecar and completion marker through
  an authorized private channel. Keep raw statement, keys and native
  identifiers on operator host. No private evidence in GitHub.
- [ ] Review the broker-native evidence schema and source authenticity
  protocol. Normalized private JSON has artifact
  `ctrader-private-native-deal-evidence-v1`, brokerId, accountType,
  currency, accountId, exact UTC cohort bounds, positions. Each position
  has positionId, instrument, original direction, entries/exits with
  dealId, positionId, instrument, direction, lots, price, UTC executedAt,
  explicit signed commission/swap; exit deals also grossPnl and netPnl.
  The current matcher requires separate entry and exit costs; if a
  broker report rolls entry fees into exit fees, normalize only from
  independently verified native facts, never double count. No certification
  without independent provenance review.
- [ ] Run actual-DEMO replay with frozen artifacts, report complete
  coverage and exclusions, comparative paired USD deltas and uncertainty,
  winner preservation, losses, fees, spread, slippage, and no promotion
  if evidence/expectancy is insufficient.
- [ ] SIG-MI: first validate one downloaded month against the existing
  M1 importer and clock anchors. Hash source and output; inspect gaps
  and validity. Then stream months sequentially from durable research
  storage and retain compact features. Preregister one genuinely new
  quote-microstructure hypothesis, causal time join, fixed training
  and held-out splits, cross-pair dependence, cost-inclusive evaluation,
  multiplicity and untouched OOS confirmation before any fitting.
  Never confuse quote updates with transaction volume.
- [ ] Keep corpus recovery A-19/A-34 open for 61 defective/missing months.
  No repeated provider throttling or production VPS research worktrees.

## Status

Code and tests were pushed incrementally, not merged into production.
No actual corrected EV campaign, full private DEMO export, paired V1/V2
performance result or MI model qualification has been completed by this
handover. Existing negative results remain provisional historical evidence;
no new profitability claim. Source audit and actual research data are the
remaining dependencies. Record exact CI and next execution checkpoint before
a new research session.
