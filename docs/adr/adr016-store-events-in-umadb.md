# ADR016 - Store events in UmaDB

- Date: 2026-08-14
- Status: ACCEPTED
- Author: Moritz E. Beber

## Decision

Generated projects store the DCB application's events in an UmaDB server, reached through the `eventsourcing_umadb` persistence module. Tests keep the event store in memory.

The choice is a two-way door. A project changes its event store by changing its environment variables, and users of the build kit are expected to adapt their own projects as they wish.

## Context

The kit generates Python services on eventsourcing 10.0 alphas, where a `DcbApplication` writes the event log. The library resolves the backend from a `PERSISTENCE_MODULE` setting, and the application reads its settings with its context name as a prefix, so the event store can be configured apart from anything else in the process.

At the time, pyeventsourcing supported two durable event stores for DCB: Postgres through `eventsourcing.dcb.postgres_tt`, and UmaDB through the `eventsourcing_umadb` adapter. SQLite had no DCB factory. Until 2026-08-14 the skills described the Postgres store as the durable option, with in-memory (POPO) as the default. The project's dependencies already included the `umadb` extra from the first commit, but no skill used it.

Commit c07c81a added the Docker development setup and with it the choice of UmaDB. `compose.yaml` runs an `umadb/umadb:0.7.5` server, and the app selects it with the app-prefixed `<APP>_PERSISTENCE_MODULE: eventsourcing_umadb` and `UMADB_URI`.

The decision lives only in `compose.yaml`. No skill mentions UmaDB: CLAUDE.md names in-memory and `postgres_tt` as the two event store backends, and the materialized-view reference still gives `eventsourcing.dcb.postgres_tt` as the write side's `PERSISTENCE_MODULE`.

## Options

1. (SELECTED) UmaDB
2. Postgres through `eventsourcing.dcb.postgres_tt`

### Option 1 (SELECTED): UmaDB

The DCB application stores its events in a dedicated UmaDB server, selected with the app-prefixed persistence setting.

#### Consequences

- Adopted because: UmaDB is built for dynamic consistency boundaries
- Adopted because: UmaDB shows exceptional performance
- Adopted despite: it adds another infrastructure component
- Adopted despite: many users of the build kit will be unfamiliar with UmaDB

### Option 2: Postgres through `eventsourcing.dcb.postgres_tt`

The DCB application stores its events in Postgres with the library's own DCB recorder, which the skills described before this decision.

#### Consequences

- Rejected because: Postgres is a general-purpose database that the library adapts to DCB, rather than a store built for it.
- Rejected despite: most users already know Postgres, and it needs no infrastructure beyond what they run anyway.

## Supporting Material

- Commit c07c81a, "add Docker development setup", which adds `compose.yaml` and `Dockerfile.development` https://github.com/Midnighter/build-kit-pyeventsourcing/commit/c07c81a3f01a3c7e011e634e821f2fe7eb6284ba
- UmaDB at v0.7.5, the server version `compose.yaml` runs https://github.com/umadb-io/umadb/tree/v0.7.5
- UmaDB benchmarks, archived 2026-07-12 https://web.archive.org/web/20260712210707/https://umadb.io/benchmarks.html
- pyeventsourcing event store benchmark at the last commit before this decision https://github.com/pyeventsourcing/event-store-benchmark/tree/0d962aaf23adc517857ecae1cdec42caeab9b69c
