# Broker-Fixture Privacy Remediation — Standalone PR (2026-11-29)

Operator directive 2026-11-29, item 10: separate the broker-fixture
privacy remediation into an independently reviewable PR targeting `main`
without rewriting shared Git history.

## Problem

Open branches targeting `main` (notably the partial-fill accounting
evidence ledger and stranded-close-order convergence lineages) carry
`apps/api/scripts/fixtures/pepperstone-demo-deal-fingerprints.csv` — a
fixture with REAL DEMO account economics (real net USD values, real
running balances, real timestamps). Merging any of those branches would
bring real broker financial values and statement provenance into the
public `main` branch.

The V2 research branch already completed the equivalent remediation for
its own lineage (RH-9: synthetic structure-preserving replacements with
byte-identical pins; `AI_ENGINE_V2_SENSITIVE_DATA_REMEDIATION_20261128.md`).
This PR ports the remediation to `main` as a standalone, independently
reviewable change.

## What this PR does

- Adds the deterministic synthetic generators:
  - `apps/api/scripts/v2-synthetic-pepperstone-fingerprints-fixture.cjs`
    (424-row structure-preserving corpus: 423 distinct economic
    fingerprints, exactly one duplicated-economics pair as the first two
    transactions, exact running-balance chain, a -6.00 USD/lot
    commission-residual family as a published standard-commission
    assumption, mixed lot sizes including 0.01 micro lots) with FULLY
    SYNTHETIC economics — synthetic dates, prices, nets and balances;
    nothing derived from any real account;
  - `apps/api/scripts/research/v2-synthetic-broker-statement-fixture.cjs`
    (synthetic statement in the same CSV structure).
- Replaces `apps/api/scripts/fixtures/pepperstone-demo-deal-fingerprints.csv`
  with the synthetic corpus (byte-identical to the research branch's
  remediated file; SHA-256
  `9f3b2497a9e611ec15697a116037cfb2c9f12fd93e162b0401ab2b3ba7bd45f8`).
- Adds the synthetic statement fixture
  `apps/api/scripts/research/fixtures/v2-synthetic-broker-statement-2026.csv`.
- Adds byte-identical pin tests
  (`apps/api/scripts/fixtures/synthetic-fixture-pins.test.cjs`) proving the
  checked-in files match their generators and carry synthetic-only
  economics.

## What merge order requires

Branches that still carry the REAL fixture at the same path will surface
a merge conflict when this remediation lands first; the conflict MUST be
resolved in favor of the synthetic file. After this PR merges, rebase any
open branch that adds or modifies the fingerprints fixture onto this
remediation and re-run its statement-related tests against the synthetic
corpus.

## What is NOT in this PR

- No parser or production-code behavior changes (the fixture format is
  unchanged; consumers read the same schema).
- No shared-history rewrite anywhere: this branch is a normal commit on
  top of `main`; the research branch and its frozen generations remain
  untouched.
- The ORIGINAL real-value files are preserved OFFLINE by the operator and
  never enter the repository (standing rule: private broker-account
  records only after specific authorization, never on GitHub).
