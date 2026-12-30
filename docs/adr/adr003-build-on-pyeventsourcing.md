# ADR003 - Build on pyeventsourcing

- Date: 2026-08-03
- Status: ACCEPTED
- Author: Moritz E. Beber

## Decision

Generated projects use the Python eventsourcing library (pyeventsourcing) as their event-sourcing runtime. Every slice skill emits code against its DCB API in the 10.0 pre-releases: `DcbApplication`, `Slice`, `Selector`, `Projection` and the `eventsourcing.dcb.gwt` test helpers.

## Context

The build kit turns slices on an eventmodelers.ai board into running Python code. An autonomous agent picks up each "Planned" slice, implements it with a skill, runs the checks and marks the slice done. ADR002 settles that slices use dynamic consistency boundaries (DCB) instead of streams or aggregates. That leaves the question of which Python runtime implements DCB.

A search for Python libraries found none other than pyeventsourcing that supports DCB in the intended way. Its 10.0 pre-releases offer slices with consistency boundaries, projections with runners, given/when/then test helpers, Pydantic events, and persistence on Postgres and UmaDB. The first commit depends on `eventsourcing[pydantic,postgres,umadb] ~=10.0.0a7`. It also records the API's pitfalls in `CLAUDE.md`, such as the `DcbApplication` spelling, selector tags as a subset of trigger tags, and empty selectors as global boundaries, so the agent doesn't rediscover them in each build.

## Options

1. (SELECTED) pyeventsourcing
2. UmaDB Python client directly

### Option 1 (SELECTED): pyeventsourcing

Build every skill on `eventsourcing.pydantic.DcbApplication` and `Slice`, test slices with `eventsourcing.dcb.gwt`, and drive materialized views and automations with `Projection` and a runner built on `BaseProjectionRunner`.

#### Consequences

- Adopted because: it is the only Python library found that supports DCB as intended.
- Adopted because: it provides the whole framework a slice needs (command handling, projections, test helpers and persistence), so the skills only describe how to use it.
- Adopted because: the eventsourcing package is mature and has been maintained for years.
- Adopted because: its author, John Bywater, who also wrote UmaDB, is a personal acquaintance, which gives a direct line for questions and issues.
- Adopted despite: the DCB API exists only in pre-releases, so the skills depend on an API that can still change.
- Adopted despite: slices follow the library's class-based `Slice` style instead of functional deciders, with the library as a layer between the slice code and the event store.
- Adopted despite: a single maintainer develops the package, a bus factor of one.

### Option 2: UmaDB Python client directly

Use UmaDB's Python client as the DCB event store and write the application layer in the kit, as functional deciders that sit close to the client API.

#### Consequences

- Rejected because: the kit would have to rebuild most of what pyeventsourcing already provides: slice execution, projections, tracking and test helpers.
- Rejected despite: it would allow the decider pattern in a style close to functional programming.
- Rejected despite: generated code would stay close to the client API, without extra layers and dependencies in between.

## Supporting Material

- eventsourcing documentation on dynamic consistency boundaries, as of v10.0.0a7: https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0a7/docs/topics/dcb.rst
- UmaDB Python client, as of v0.7.1: https://github.com/umadb-io/umadb/tree/v0.7.1/umadb-python
