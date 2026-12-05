# Follow the code

Source paths in this guide refer to the repository checkout. Start at `src/index.ts`. The named Workforce facade is the
application API. Each resource lives in one module and uses the same command
runner and read methods. The resource types come from their implementations;
there is no separately maintained signature catalogue.

## Which file owns what?

| File                                                      | Responsibility                                                                                       |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| model.ts                                                  | Immutable domain records, time quantities and inputs                                                 |
| index.ts                                                  | Public exports and named facade                                                                      |
| assignments.ts, patterns.ts                               | Planned work and materialized recurrence                                                             |
| availability.ts, planning-checks.ts                       | Caller-owned recurring availability, qualification, overlap and independent staffing-coverage checks |
| attendance.ts, events.ts                                  | Observed work, confirmation, raw events and correction                                               |
| exceptions.ts, reviews.ts                                 | Leave/absence and reviewed result transitions                                                        |
| resources.ts, subject.ts                                  | Shared reads, configuration and person/engagement defaults                                           |
| session.ts, commands.ts                                   | Scope/actor, batched reads, revision plans, exact retry and publication                              |
| storage.ts, memory-store.ts                               | Host contract and executable reference adapter                                                       |
| calculations.ts, query.ts                                 | Load bounded fact sets and compose reports                                                           |
| accounting-context.ts, accounting-dates.ts                | Select relevant facts and complete local accounting windows                                          |
| accounting-calendar.ts                                    | Prepare effective policy, local days and numeric counting buckets                                    |
| overtime-policy.ts, accounting-valuation.ts               | Compile selections and allocate fixed/planned quotas, designated overtime and tiers                  |
| accounting-segments.ts, accounting-sweep.ts               | Emit physical contributions and reconcile interval boundaries                                        |
| accounting.ts, accounting-output.ts, person-accounting.ts | Classify time, aggregate quantities, retain attribution and report discrepancies                     |
| time.ts, intervals.ts, planning.ts                        | Shared local-clock, interval and recurrence rules                                                    |
| validation.ts, errors.ts                                  | Domain invariants and stable failure codes                                                           |

Files above are under src/. Read the resource JSDoc and
[DOMAIN.md](DOMAIN.md) for terminology.

Optional extensions have separate owners: derived-time.ts compiles and
allocates additive labels on the primary classification fragments;
constraints.ts evaluates explicit physical work/rest rules using interval
algebra, cached calendar dates and bounded logical-duty selectors;
leave-ledger.ts validates dated quantities, and leave-balances.ts uses
the existing session runner and one account revision for grants and
reservations. Ordinary time calculations never read a leave account or
run constraint checks. planning-checks.ts is a separate optional read-only
evaluator over assignments and exceptions, with caller-owned availability,
qualification tags and demand. It reuses recurrence and physical interval
algebra; no new storage entity or accounting hot-path step.

The standard row adapter lives in rows.ts. The generic host supplies native
indexed row reads and key-local locked writes; the core owns canonical
payload/search projection, command receipts, ownership checks and archived
revisions. Physical grouping by current/history/command role does not
change the logical row contract. createWorkforceFromRows composes the same facade. The full
WorkforceStore remains the explicit native-atomic/custom provider boundary.

## Trace a mutation

Example: attendance.confirmAssignment.

1. attendance.ts enters the shared runner. session.ts binds the actor and
   checks command replay before creating a command-local Session.
2. The attendance operation resolves the published assignment and checks its
   expected revision. It stages an actual record retaining the plan's historical
   identity in that Session.
3. commands.ts validates the ordered command plan. An optimistic adapter
   persists the plan, checks each record revision and completes the receipt.
   An atomic adapter publishes that same plan and completed receipt together.
4. The caller receives the original result on an exact retry. A later
   correction creates another revision; it does not rewrite the old one.

There is no implicit database write inside calculation code, and no
organization-wide snapshot requirement.

## Trace a time report

Example: workforce.time.calculate(query).

1. calculations.ts loads relevant arrangements, calendars and policies.
   accounting-context.ts resolves the complete local day/counting-period context and
   extends planned-work reads where date-based exceptions require it.
   calculations.ts reads physical and authored-roster ranges and any linked
   event evidence, merging duplicate identities.
2. accounting-context.ts groups the exact relevant records by person and
   engagement and collects input references when requested.
3. accounting-calendar.ts prepares effective calendar/policy intervals.
   accounting-dates.ts caches exact date boundaries within this calculation.
   Shared calendar templates retain the current owner's arrangement identity
   through its index; no person-specific metadata is borrowed.
4. accounting-segments.ts converts assignments, active/standby attendance,
   breaks and exceptions to physical interval contributions, counts duties,
   and retains the evidence needed for discrepancy checks.
5. accounting-sweep.ts merges chronological contribution streams and
   calendar boundaries. Ordered disjoint streams use a cursor, while genuine
   overlap retains all active sources. The internal active view is reused;
   snapshot callers get stable copies. Do not retain the mutable sweep view.
6. overtime-policy.ts compiles selected categories and rule limits once per
   policy. accounting-valuation.ts allocates designated, daily and longer
   period overtime using numerical counters; it merges planned coverage
   and reuses the prepared sweep only when planned/count-only-first rules
   need complete-bucket preparation. accounting.ts retains independent
   physical and credited quantities and emits the shared classification. It clips the reported results only after
   applying complete counting-period context. accounting-output.ts handles
   attribution and output; person-accounting.ts unions physical time across
   multiple selected engagements.

time.summarize and time.summarizePeople use the same reconciliation and
classification path, without constructing detailed entries, diagnostic
output or input-reference lists they do not return. There is no separate
simplified accounting engine. Reviews and composed accounting queries keep
their required provenance.

## Verification

Run npm run check. The fixture suite exercises public workflows, independent
interval/counting oracles, timezone boundaries, review history, conformance
and output-mode equivalence. The package's separate conformance entry point
checks host storage behavior against the declared guarantee; real adapters
still need their own index and durability tests.

For changes to the accounting hot path, benchmark full results and
quantity-only calls separately, preserving input, context and output
semantics. See [ASSURANCE.md](ASSURANCE.md).
