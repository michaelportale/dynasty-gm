# ADR 0002: Store league history as structured data, not generic memory

**Status:** Accepted

## Context

Every league trade may later be useful as a comparable transaction. It has clear participants, assets, and dates and should be queried reliably.

## Decision

Store trades, roster snapshots, settings, and transactions as structured records. Keep personal beliefs, decision notes, and cautiously inferred league tendencies as separate, editable knowledge with confidence and provenance.

## Consequences

- Historical analysis remains auditable and filterable.
- The system avoids confusing a transaction with an interpretation of that transaction.
- Semantic retrieval may be added later as an index over these records; it is not the source of truth.

