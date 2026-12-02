# ADR 0001: Start with a read-only league integration

**Status:** Accepted

## Context

The initial product supports decisions; it does not need to execute transactions. Writing into a league platform increases permission scope and creates avoidable operational risk.

## Decision

Use read-only synchronization for the first product increments. The application will create timestamped snapshots of league state and present trade recommendations for the manager to act on manually.

## Consequences

- A smaller and safer first integration surface.
- Clear separation between advice and execution.
- Recommendations can become stale, so freshness must be surfaced prominently.

