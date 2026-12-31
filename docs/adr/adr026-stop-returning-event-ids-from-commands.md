# ADR026 - Stop returning event ids from commands

- Date: 2026-12-28
- Status: ACCEPTED
- Supersedes [ADR011 - Return event ids and position from commands](adr011-return-event-ids-and-position-from-commands.md)
- Author: Moritz E. Beber

## Decision

A command route does not return the ids of the events its command recorded. The kit deletes `CommandOutcome`, its own `CommandSlice` base class and the capture of event ids in the `do()` override. Slices subclass the library's `CommandSlice`, and the override only wraps the library's `do()` in metadata and tracing.

## Context

ADR011 made every command answer with the ids of the events it recorded, so that clients could refer to them in later requests. The library's `do()` dropped them, so the kit captured them in its one `do()` override and carried them on a `CommandSlice` base class of its own.

A later request names the ids that events carry in their tags, never an event's own id. What a client needs after a creating command is the new id that goes into the boundary tag, and an event id cannot stand in for it: `trigger_event` builds the envelope, and with it the `event_id`, only after the tags are fixed. Since ADR025 a creating command's route mints that id and returns it by name. No route takes an event id and no template tags an event with one. The only reader of `eventIds` is the metadata integration test, which uses the first id to find the event it checks.

eventsourcing 10.0.0b5 also removes the reasons for the kit's own machinery. `DcbApplication.do()` returns the append position for a command slice, so the kit no longer needs to capture it. The library ships its own `eventsourcing.pydantic.CommandSlice`, whose name clashes with the kit's. And the capture code relies on a7 names, `new_decisions` and `envelope.uuid`, which b5 removed.

## Options

1. (SELECTED) Return no event ids
2. Keep ADR011: return event ids from every command
3. Return event ids only on routes that opt in

### Option 1 (SELECTED): Return no event ids

Command responses carry no event ids. `command.py` keeps only the response models, and the `do()` override becomes `super().do(s)` inside `command_metadata()` and `command_span(s)`, with `@overload`s that match the library's.

#### Consequences

- Adopted because: a client gets the ids it names in later requests, a creating command's minted id among them, and no ids it has no use for.
- Adopted because: the kit drops `CommandOutcome`, its own `CommandSlice` and the capture code, and with them the outcome state on the slice and its shared class-level default.
- Adopted because: slices subclass the library's `CommandSlice`, which removes the name clash.
- Adopted despite: every generated command response loses `eventIds`, which changes the wire format for existing projects when they port.
- Adopted despite: the metadata integration test has to find the recorded event some other way than by its id.
- Adopted despite: a project that later needs event ids has to capture them itself, by overriding `collect_triggered_events()` on a slice base class of its own.

### Option 2: Keep ADR011: return event ids from every command

The status quo, ported to b5. A kit base class overrides `collect_triggered_events()`, which `DcbRepository.save()` calls before it appends, to record each event's `event_id`, and every response carries `eventIds`.

#### Consequences

- Rejected because: no client needs event ids, and the id a client does need is the id a creating command's route mints (ADR025).
- Rejected because: the kit would keep its own command base class, under a name that clashes with the library's or a new one, and capture code to maintain against library internals.
- Rejected despite: generated responses and the metadata test would stay as they are.

### Option 3: Return event ids only on routes that opt in

Command responses carry no event ids by default, and a route that wants them uses a response model that adds `eventIds`, captured through the same `collect_triggered_events()` override.

#### Consequences

- Rejected because: the case it served, telling a client the new id in a creating command's boundary tag, is met by returning the minted id.
- Rejected because: the kit would still carry the capture code and its base class for a feature no route uses.
- Rejected despite: event ids would stay one setting away for a project that wants them.

## Supporting Material

- `DcbApplication.do()` in eventsourcing 10.0.0b5, which returns the position for a command slice https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0b5/eventsourcing/application.py#L1235-L1269
- `trigger_event()` and `collect_triggered_events()` in eventsourcing 10.0.0b5, which build the envelope after the tags are fixed and drain it on save https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0b5/eventsourcing/domain.py#L279-L309
- `DcbRepository.save()` in eventsourcing 10.0.0b5, which collects the triggered events before appending them https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0b5/eventsourcing/application.py#L1387-L1409
- The library's `CommandSlice` and `QuerySlice` in eventsourcing 10.0.0b5 https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0b5/eventsourcing/pydantic/mutable.py#L17-L26
- The commit that introduced the outcome capture under ADR011 https://github.com/Midnighter/build-kit-pyeventsourcing/commit/b69a025df2adaee5453caba81470e899381f326e
- The metadata integration test, the kit's only reader of `eventIds` https://github.com/Midnighter/build-kit-pyeventsourcing/blob/7969ed4cbfd90f55b0e3894cd0c5e625f615daf6/templates/build-kit/references/metadata.md?plain=1#L503-L522
