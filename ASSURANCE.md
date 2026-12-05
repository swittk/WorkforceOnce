# Assurance and adoption

This is an unpublished draft with one current pre-release contract. Licensing
remains undecided. Passing tests does not authorize a merge or a package release.

## Executable checks

Run npm run check to type-check, build and execute the test corpus. It includes:

- Independent fixed-result accounting scenarios and a deterministic
  minute-resolution oracles for physical union, daily-first thresholds and 120 combinations of advanced valuation.
- Count-only-first and chronological ordering, selected categories and codes, planned
  thresholds, designated overtime, tier splits, longer calendar periods and review freshness.
- Cumulative derived labels and upstream period context, physical planned/actual
  constraint checks including split-duty identity reads, dated entitlement
  reservations, concurrent capacity and optimistic interruption recovery.
- Interval algebra, overnight work, recurrence anchors, local calendar boundaries,
  daylight-saving gaps/folds and non-hour transitions.
- Standard generic indexed row provider, full optimistic conformance,
  scope/kind identity, native-sized pages, archive retry and optional-field updates.
- Typed constraint findings without enforcement, review rejection evidence and
  expected calculation identity, typed query selection and lossless issue grouping.
- Scoped storage selectors, pagination, record revision conflicts, interrupted
  writes and exact resumption, atomic rollback, idempotency receipts, provenance uniqueness and immutable history.
- Explicit paid-break defaults/opt-out, disputed evidence, nonduplicated credit, paid absence,
  weekly target independence and planned/attended standby quantities.
- Person-level physical unions, cross-engagement overlap advisories, independent
  accounting policies, and summary/detail parity.
- Complete facade workflows, approval staleness after corrections and late
  insertions, preserved historical reviews and relevant changes during review publication.
- Event reconciliation, adjacent sessions and deliberate ownership of discarded
  or corrected evidence.
- Progressive configuration, bound actor and local-date defaults, inherited
  activity definitions, logical duty counts, bulk command read bounds, partial
  corrections, granular review, acknowledgement freshness and summary parity.

The tests use synthetic data. The separately imported
runWorkforceStoreConformance suite (see STORAGE.md) exercises both memory
guarantees and can be run unchanged by a durable adapter consumer. Its tests
cover observable behavior, not database-specific query plans or distributed
failure guarantees.
The CI matrix targets Node.js 18, 20, 22 and 24. The examples exercise the built ESM
entry point. The library has no runtime package dependencies or Temporal global.
The core compiles against ES2022 alone, with no Node or DOM ambient types.
For a native browser ESM smoke test, build the package, serve the checkout with
a static HTTP server and open test/browser-smoke.html. It checks interval
union, a daylight-saving boundary and the full example approval workflow.
No browser bundler or polyfills are required.

Run npm run bench for a bounded synthetic calculation benchmark. It reports
workload size, output size and median elapsed time for full, summary-with-diagnostics and quantity-only
calculations in UTC and Bangkok, with quantity conservation and summary parity checks. Timings depend on the host, timezone database and competing workloads;
the benchmark excludes durable storage and application network latency.

The planning evaluator is checked against an independent minute-grid oracle,
including overlapping plans, breaks, leave, qualification and availability
restrictions. The real adapter conformance workflow also checks staffing
coverage through existing indexed assignment/exception reads.

## Before a release or production adoption

- Choose licensing and explicitly approve publication.
- Complete formal lifecycle modeling and executable refinement conformance on
  the exact proposed release source. This draft does not yet contain a TLA+
  suite or claim a formal proof.
- Qualify the selected real storage guarantee, including concurrent record/key-local writes,
  indexed pagination, history preservation and crash/retry behavior.
- Validate business-specific arrangements, calendars and overtime treatment
  against fixed examples. The included thresholds are a stated calculation
  policy, not a certificate of statutory payroll compliance.
- Implement application authorization, review screens, retention and import
  provenance, then reconcile representative adopted data.
- Review and benchmark the exact release artifact.

A full HR/payroll application also needs employee lifecycle, entitlement balances,
localized money calculations and statutory workflows. These remain outside the
scope documented in SCOPE.md.
