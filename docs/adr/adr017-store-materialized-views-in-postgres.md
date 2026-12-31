# ADR017 - Store materialized views in Postgres

- Date: 2026-08-14
- Status: ACCEPTED
- Amended by [ADR023 - Choose each materialized view's backend by its persistence settings](adr023-choose-each-materialized-views-backend-by-its-persistence-settings.md), 2026-12-27: Each view is in memory by default and picks its backend through its own persistence settings.
- Author: Moritz E. Beber

## Decision

Durable materialized views live in their own Postgres database, reached through the `eventsourcing.postgres` persistence module and kept apart from the event store. Tests keep views in memory.

Unlike the event store, this choice is not a simple two-way door. Each backend needs its own hand-written view class, with its own tables, locking and transactions, and automation ledgers are customized the same way. Moving a view or ledger to another backend therefore means writing and testing new code, not only changing settings.

## Context

A materialized view in the kit is a tracking recorder that a projection runner fills from the event log. The library builds it through a factory resolved from `PERSISTENCE_MODULE`, and a view reads its settings with its projection name as a prefix before the bare name, so a view can sit on a different backend from the event store.

Before 2026-08-14 the skills offered two view backends: `POPOTrackingRecorder` in memory as the default, and `PostgresTrackingRecorder` as the durable one. They told builders to write the Postgres implementation only when a slice asked for durability. It is assumed that the typical view changes continuously, which makes Postgres a much more solid choice for production-grade infrastructure. SQLite would be a better fit to distribute a slowly changing view as a self-contained file.

Commit c07c81a added the Docker development setup. Its `compose.yaml` runs a `postgres:17.10-alpine` database named `projections` and sets the bare `PERSISTENCE_MODULE: eventsourcing.postgres` with the `POSTGRES_*` connection settings, which every view falls back to. The event store runs in a separate UmaDB server. The same day, c7b9dac recorded what the first Postgres projection taught: a view owns a second connection pool that the lifespan must close, and the tracking insert must come first in a transaction.

## Options

1. (SELECTED) A separate Postgres database
2. In memory only

### Option 1 (SELECTED): A separate Postgres database

Views use `PostgresTrackingRecorder` subclasses in a Postgres database of their own, configured with the bare persistence setting.

#### Consequences

- Adopted because: views survive restarts and continue from their tracked position instead of replaying the whole event log
- Adopted because: Postgres is a familiar, production-grade database for data that changes continuously
- Adopted despite: it adds a database to run next to the event store
- Adopted despite: each view opens a second connection pool, which the app must close on shutdown

### Option 2: In memory only

Views use `POPOTrackingRecorder` subclasses and rebuild from the event store on every start.

#### Consequences

- Rejected because: every start replays the whole event log, and views are unavailable until they catch up
- Rejected despite: it needs no infrastructure and is what tests use

## Supporting Material

- Commit c07c81a, "add Docker development setup", which adds `compose.yaml` and `Dockerfile.development` https://github.com/Midnighter/build-kit-pyeventsourcing/commit/c07c81a3f01a3c7e011e634e821f2fe7eb6284ba
- Commit c7b9dac, "add learnings from postgres projection" https://github.com/Midnighter/build-kit-pyeventsourcing/commit/c7b9dac2f592b3a2b89eca465faadda1f2c64a67
