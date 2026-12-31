# ADR023 - Choose each materialized view's backend by its persistence settings

- Date: 2026-12-27
- Status: ACCEPTED
- Amends [ADR017 - Store materialized views in Postgres](adr017-store-materialized-views-in-postgres.md)
- Author: Moritz E. Beber

## Decision

Each materialized view and automation ledger picks its backend from its own persistence setting. `create_view()` reads `<PROJECTION>_PERSISTENCE_MODULE`, then the bare `PERSISTENCE_MODULE`, and defaults to in-memory (POPO). It then takes the matching class from the slice's `_VIEW_CLASSES` mapping. A module with no implementation fails at startup with a message naming the variable to set. The template `compose.yaml` no longer sets the bare module, so views stay in memory unless a view with a Postgres implementation adds its own line.

## Context

ADR017 put durable views in a separate Postgres database. The template `compose.yaml` selected it with the bare `PERSISTENCE_MODULE: eventsourcing.postgres`, which every view falls back to. ADR017 also notes that each backend needs its own hand-written view class. The skills write only the POPO class unless a slice asks for durability, because an unused second implementation is dead code. `create_view()` defaulted to the POPO class, and the lifespan had to pass `view_class` and a matching `env` to get a Postgres view.

On 2026-12-27, building the demo app with the skills and running it on the template compose stack, the app failed at startup. The global setting chose the Postgres factory, while the demo's two automation ledgers, `archive_item` and `publish_cart`, had only POPO classes. The factory's bare `assert issubclass(tracking_recorder_class, PostgresTrackingRecorder)` stopped the lifespan with an `AssertionError` that did not say what to change.

The library already allows per-view settings. A view's `Environment` is named after its projection, and `Environment.get` tries `{NAME}_{KEY}` before the bare `{KEY}`, so `ARCHIVE_ITEM_PERSISTENCE_MODULE` sets one view's backend. Two things kept this from working: `create_view()` always defaulted to the POPO class, and compose set a global module that every view inherited.

Both backends should stay available, configured per view. With a mapping from persistence module to view class, `create_view()` can make the same prefixed-then-bare lookup as the factory and raise `InfrastructureFactoryError` for a module the view does not implement. Under compose, POPO-only ledgers then start, and a view with a Postgres implementation moves to Postgres with its own line and stays in memory without it.

## Options

1. (SELECTED) Pick each view's class by its own persistence module
2. Keep one bare persistence module for all views
3. Keep all views in memory in the compose stack

### Option 1 (SELECTED): Pick each view's class by its own persistence module

Each slice's projection module keeps `_VIEW_CLASSES`, listing only the implementations that exist. With no `view_class` argument, `create_view()` resolves the module with the same lookup the factory makes and picks the class from the mapping. An explicit `view_class` still wins, so tests can pin a backend. Compose sets one `<PROJECTION>_PERSISTENCE_MODULE` line for each view with a Postgres implementation, and every Postgres view shares the `POSTGRES_*` connection settings.

#### Consequences

- Adopted because: apps with POPO-only views and ledgers start under the template compose stack.
- Adopted because: one view moves to Postgres by adding its class to `_VIEW_CLASSES` and one line to compose, while other views stay where they are; the lifespan keeps calling `create_view()` bare.
- Adopted because: a module with no implementation fails with a message naming the variable to set, instead of the factory's bare `assert`.
- Adopted because: it keeps the skills' rule to write a Postgres class only when a view is deployed durably.
- Adopted because: it follows a design already proven in course-subscriptions-app.
- Adopted despite: every slice repeats the mapping and the lookup, which duplicates the one the factory makes internally.
- Adopted despite: compose no longer makes views durable by default; a view with a Postgres class but no line of its own quietly stays in memory and rebuilds on every start.
- Adopted despite: the demo has no Postgres view, so the Postgres path was tested only through course-subscriptions-app.

### Option 2: Keep one bare persistence module for all views

The prior state: compose sets the bare `PERSISTENCE_MODULE: eventsourcing.postgres`, every view inherits it, and the lifespan passes the matching `view_class`.

#### Consequences

- Rejected because: any app with a POPO-only view or ledger fails at startup under compose, with an `AssertionError` that does not say what to change.
- Rejected because: all views must sit on the same backend.
- Rejected despite: it needs one setting and no selection code in the slices.

### Option 3: Keep all views in memory in the compose stack

Compose drops the bare setting and offers no way to put a view in Postgres.

#### Consequences

- Rejected because: it gives up durable views, which ADR017 chose for production.
- Rejected despite: it is the smallest change and needs no new code in the slices.

## Supporting Material

- Commit b89006a, "feat: choose each materialized view's backend by environment" https://github.com/Midnighter/build-kit-pyeventsourcing/commit/b89006add08d4dc5a0286b76c7dc8f45775a3bab
- Commit 45edcd7 in course-subscriptions-app, "feat: enable postgres materialized views", which adds `_VIEW_CLASSES` and `_select_view_class` https://github.com/Midnighter/course-subscriptions-app/commit/45edcd79b5ce200476c33cd24b7f12bfdcc9f33a
