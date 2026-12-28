# ADR 0004: Keep the Python reader and TypeScript evaluator

**Status** Accepted, 2026-12-27

## Context

The earlier roadmap called for retiring the Python reader before building
league inventory. Authentication, pending-offer normalization and publication
already have a single implementation. The evaluator can use public roster,
draft and completed-trade data independently. The compatibility problems we
found involved the snapshot location, proposal IDs and the report printed
after a save. A change of language would still require solving all three.

## Decision

Adopt Option A and close the full reader migration. Maintain two independently
runnable commands with a versioned private JSON file between them.

- Python owns the hidden prompt, Keychain access, the fixed authenticated
  pending-offer query, public decoding reads, normalization and publication.
  The reader uses the standard library and runs without Node.
- TypeScript owns public reads for analysis, current inventory, evaluation,
  reporting, decision review and backtesting. It never launches the reader,
  reads a session or sends an authenticated request. Manual trades and
  backtests need no pending-offer file. Future inventory work belongs here.
- The reader writes v1 under `sleeper/` beside the chosen config. This matches
  the evaluator and retains the default without a second override. A different
  location starts its own history. Neither command searches other directories.
  Both check league, user and roster before using the previous report.
- If validation or a write fails, the prior latest file stays intact. The
  evaluator can still use valid rows from a damaged batch and excludes
  ambiguous IDs from decisions. Both suites check the same reviewed
  [synthetic reports](../../tests/parity/reader/v1/) in CI. Review changes
  on both sides and retain cases for older supported files.

## Alternatives considered

A TypeScript reader with a native credential helper (Option B) could share
more types and public transport. Keeping the session out of JavaScript would
require a trusted native build, a new interface for the authenticated read and
separate verification of Keychain behavior and compatible file locking.
Handling the session directly in Node would put that runtime and its loaded
dependencies in the credential path. Neither change adds evidence for a
trade decision. A subprocess bridge or local service would couple the
commands and add an invocation or service boundary to secure.

## Consequences

We maintain two toolchains and some independent validation. A file can be
stale, incomplete or edited between runs. The evaluator checks the snapshot
again and verifies current rights before treating terms as actionable.
Keeping npm dependencies out of the credential process reduces exposure.
It offers no protection against arbitrary code running as the same OS user.
The existing [read-only rules](0001-read-only-league-integration.md) and
[reader safety limits](../sleeper-reader.md) still apply.

Reconsider if coordinated changes repeatedly cause contract defects, measured
maintenance costs justify replacing the writer, or a platform change requires
redesigning credential storage. Any replacement must first demonstrate
credential isolation, read-only requests, safe errors, compatible locking
and recovery, and parity against the reviewed corpus.
