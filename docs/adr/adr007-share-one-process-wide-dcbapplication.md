# ADR007 - Share one process-wide DcbApplication

- Date: 2026-08-11
- Status: ACCEPTED
- Amended by [ADR028 - Place each event processor where its state lives](adr028-place-each-event-processor-where-its-state-lives.md), 2026-12-28: Every processor over a durable store gets its own application from processor_app() instead of sharing the process-wide one.
- Author: Moritz E. Beber

## Decision

A generated project has exactly one application, `{ProjectName}App` in `application.py`, which the FastAPI lifespan opens as a context manager and yields into request state as `dcb_app`. Slices never define an application or a dependency factory of their own; every route reads the shared instance through `get_application`, and projection runners and automations subscribe to that same instance.

## Context

The first draft of the build skills gave each state-change slice its own `DcbApplication` subclass in `slice.py` and a route dependency wrapped in `@lru_cache(maxsize=1)`, which "persists the app across requests so replay uses a single event store". Integration tests had to override that factory with `dependency_overrides` so state did not leak between tests.

Building real slices with the kit exposed two faults. With no persistence configured, `DcbApplication` uses an in-memory store, and each instance gets its own. Per-slice applications therefore could not see each other's events: a member invited through one endpoint was invisible to the next. Second, `lru_cache` has no teardown hook, so `close()` never ran, which under Postgres also skips the connection-pool teardown, and the cached instance pinned the first test's store across later tests.

Commit 11f7a2c replaced the per-slice applications with the central `{ProjectName}App` and moved its lifetime into the lifespan. It still exempted materialized views, because `ProjectionRunner` constructs its own application from a class and could not be handed the shared instance. Commit 9cda312 closed that gap the same day: runners became `SharedAppProjectionRunner` instances built on `BaseProjectionRunner` with the shared app, started by a process-wide supervisor in the same lifespan, because an automation's loop only closes when it subscribes to the store its command writes to. Commit c5b5a74 then made `application.py` part of first-time project setup as "the one process-wide application".

## Options

1. (SELECTED) One process-wide application owned by the FastAPI lifespan
2. One application per slice, cached with `lru_cache`
3. Runner-owned applications for projections, shared application for routes

### Option 1 (SELECTED): One process-wide application owned by the FastAPI lifespan

`{ProjectName}App` is entered with `with` in the lifespan, yielded as `dcb_app`, and read off `request.state` by `get_application`. Projection runners take the same instance, and the app is entered first so it closes last. Integration tests use the real `create_app()` inside a `TestClient` block, so each test gets a fresh app over a fresh in-memory store.

#### Consequences

- Adopted because: every route, view and automation reads and writes one store, so events written by one slice are visible to every other slice, also under the in-memory default.
- Adopted because: the lifespan closes the application, so Postgres connection pools are torn down on shutdown.
- Adopted because: integration tests need no `dependency_overrides`, and testing the real app also catches route-prefix collisions between slices.
- Adopted despite: `BaseProjectionRunner.__exit__` closes the app it was given, so the kit has to carry `SharedAppProjectionRunner` to stop a runner from closing the shared pool, which cannot be reopened under Postgres.

### Option 2: One application per slice, cached with `lru_cache`

Each slice package defines its own `DcbApplication` subclass and a `@lru_cache(maxsize=1)` dependency factory, as the kit's first draft did.

#### Consequences

- Rejected because: separate instances get separate in-memory stores, so slices cannot see each other's events.
- Rejected because: `lru_cache` has no teardown, so `close()` and pool teardown never run, and tests must override every factory to avoid sharing state.
- Rejected despite: each slice is self-contained and adding one never touches shared modules.

### Option 3: Runner-owned applications for projections, shared application for routes

Routes share `{ProjectName}App`, while each `ProjectionRunner` constructs its own application from a class, as 11f7a2c left materialized views.

#### Consequences

- Rejected because: under the in-memory store a runner's private application never sees the events the routes write, so a view never updates and an automation never sees its trigger or drains its ledger.
- Rejected despite: it uses the library's `ProjectionRunner` unchanged, with no subclass to keep in step with `BaseProjectionRunner`.

## Supporting Material

- Commit 11f7a2c, "feat: improve skills from build experience", which introduced the central application https://github.com/Midnighter/build-kit-pyeventsourcing/commit/11f7a2ce05c55acce52fc4638c53541d545a2815
- Commit 9cda312, "feat: operate projection runners with threads", which put projection runners on the shared application https://github.com/Midnighter/build-kit-pyeventsourcing/commit/9cda312c337052b59493c2dcc76fefed00d6ebcf
- Commit c5b5a74, "feat: add setup instructions", which added `application.py` to first-time setup https://github.com/Midnighter/build-kit-pyeventsourcing/commit/c5b5a74657d281d7f51a492aa83ff8fd6ee57df8
- `CLAUDE.md` as of c5b5a74, sections *Application wiring* and *Projection runners* https://github.com/Midnighter/build-kit-pyeventsourcing/blob/c5b5a74657d281d7f51a492aa83ff8fd6ee57df8/templates/root/CLAUDE.md#L135
