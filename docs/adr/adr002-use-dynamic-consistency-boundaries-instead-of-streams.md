# ADR002 - Use dynamic consistency boundaries instead of streams

- Date: 2026-08-03
- Status: ACCEPTED
- Author: Moritz E. Beber

## Decision

Generated projects enforce invariants with dynamic consistency boundaries (DCB), not with one event stream per entity. Each command is a pyeventsourcing `Slice` whose `consistency_boundary()` returns a `Selector` of event types and tags; `DcbApplication.do()` replays the selected events into the slice, and by default the same selector serves as the append condition for the events the slice emits, although for some slices a simpler query is adequate.

## Context

The kit turns an eventmodelers.ai board into code one slice at a time: an agent picks up a planned slice, implements it from its `slice.json`, and marks it done. Each slice should be implementable without touching the code of other slices in the same context. Events are shared per context in one `events.py`; nothing else is.

Aggregates fit this badly. An aggregate puts every command for an entity on one class that owns the entity's state, so several slices on the same entity would edit the same class. Keeping only the aggregate's stream of events, without the class, would achieve much the same as DCB: a slice replays the stream of the entity it changes and appends to it with an expected version.

DCB is more flexible still. A slice selects only the event types its own invariant depends on, and an invariant across two entities lists two tags instead of spanning two streams. A stream is also just a special case: one tag per entity, such as `licence:{licence_id}`, selects exactly what that entity's stream would hold.

pyeventsourcing 10.0.0a7, the version the kit pinned (`~=10.0.0a7`), supports streams well only through aggregates. Every skill in the first commit builds on the DCB API (`eventsourcing.pydantic.Slice`, `DcbApplication`, `Selector`) and tests slices with the `eventsourcing.dcb.gwt` given/when/then helpers.

## Options

1. (SELECTED) Dynamic consistency boundaries per slice
2. One event stream per entity
3. Aggregates

### Option 1 (SELECTED): Dynamic consistency boundaries per slice

Each state-change and automation slice subclasses `Slice`, projects its replayed events through `@event` handlers onto its own attributes, validates the command in `execute()`, and emits events with `trigger_event(..., tags=...)`. The boundary tags name the entity the invariant guards; an empty tag list is a global boundary and must be justified in the docstring.

#### Consequences

- Adopted because: one slice maps to one class and one folder, so the agent builds a slice without editing shared domain objects, which matches how the board hands out work.
- Adopted because: a slice loads only the events its invariant needs, and a cross-entity invariant is a second tag, not a redesign.
- Adopted because: per-entity streams remain expressible as a single entity tag, so nothing streams offer is lost.
- Adopted because: the boundary query as the default append condition is more than enough, so concurrent commands on the same entity conflict and commands on different entities do not. A simpler query may suffice too.
- Adopted because: the boundary tag gives later conventions a single source, such as the entity segment of each command's URL.
- Adopted despite: correctness depends on tags that nothing checks at runtime. Selector tags must be a subset of the tags passed to `trigger_event`, or the replay silently misses events and the invariant breaks.
- Adopted despite: the kit must itself teach how to choose a slice's boundary tags and keep them in line with the tags its events carry, in the skills and in the *pyeventsourcing DCB API quick reference* in `CLAUDE.md`, because DCB is newer and less widely known than streams and aggregates.

### Option 2: One event stream per entity

Each slice reads the stream of the entity its command changes, decides against the replayed state, and appends to that stream with an expected version, without an aggregate class owning the entity.

#### Consequences

- Rejected because: pyeventsourcing supports streams well only through aggregates, so slices would have to work against the library.
- Rejected because: a stream fixes the boundary to one entity, while DCB can narrow it to the event types an invariant needs or widen it to several entities.
- Rejected despite: it would achieve much the same as DCB for single-entity invariants, with a model that is more widely known.

### Option 3: Aggregates

Each entity is an aggregate class in the library's `Application`, holding every command for that entity and its state.

#### Consequences

- Rejected because: several slices on the same entity would edit one shared class, which contradicts building the board one self-contained slice at a time.
- Rejected despite: it is the library's longest-standing and best-documented style.

## Supporting Material

- Deciding commit, the first skills built on `Slice` and `DcbApplication` https://github.com/Midnighter/build-kit-pyeventsourcing/commit/7b90a21
- *pyeventsourcing DCB API quick reference* as first written https://github.com/Midnighter/build-kit-pyeventsourcing/blob/7b90a21/templates/root/CLAUDE.md
- pyeventsourcing DCB documentation at the version the kit pinned https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0a7/docs/topics/dcb.rst
- Related records: ADR001 (vertical slices), ADR003 (build on pyeventsourcing), ADR004 (Pydantic)
