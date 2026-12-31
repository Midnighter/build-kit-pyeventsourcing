# ADR011 - Return event ids and position from commands

- Date: 2026-08-11
- Status: SUPERSEDED
- Superseded by [ADR026 - Stop returning event ids from commands](adr026-stop-returning-event-ids-from-commands.md), 2026-12-28: Command routes no longer return the ids of the events their command recorded.
- Author: Moritz E. Beber

## Decision

A command route answers with the ids of the events its command recorded and the position at which they were appended: HTTP 201 with a `CommandResponse` body on success, and HTTP 204 with no body when the command recorded nothing. A shared `command.py` provides `CommandOutcome(event_ids, position)`, a `CommandSlice` base class that carries it, and the `CommandResponse` model, and the application's one `do()` override captures the outcome.

## Context

Until this decision a generated command route returned an empty body (`{}`), so a caller learned that its command succeeded and nothing else. It could not tell when a materialized view had caught up with its own write, which read-your-writes (ADR015) needs: `TrackingRecorder.wait(context_name, notification_id, timeout)` polls for exactly the append position of that write. Nor could it refer in later requests to what its command had recorded, so the route also returns the ids of the recorded events for clients to use in those requests.

The library's `DcbApplication.do()` loses both values. `repository.save()` returns the position as an `int` and `do()` drops it, and `save()` calls `collect_events()`, which drains the slice's `new_decisions`, so the event ids are gone afterwards too. Both can only be captured between `execute()` and `save()`, which means overriding `do()`. `application.py` was already allowed exactly one process-wide `do()` override, written once and never per slice, so that override does the capturing.

`do()` serves both commands and on-demand view replays and returns the slice it was given, and the library gives both kinds the same `Slice` base. The outcome therefore rides on a new `CommandSlice` base rather than on `do()`'s return value, which keeps `do()`'s `-> TSlice` signature and every view route that depends on it. The same base lets `do()` tell a command from a replay. `CommandSlice.outcome` defaults to an empty outcome (no ids, no position) rather than `None`, so a route reads `outcome.position` without narrowing an optional first. Because that default is a class attribute shared by every subclass, both fields are immutable and `event_ids` is a tuple.

Every successful command appends events, so success is always 201, whatever the verb in the slice name. `do()` skips `save()` when `new_decisions` is empty, which leaves no position to report; that case answers 204, the only other success code.

## Options

1. (SELECTED) Capture the outcome on a `CommandSlice` and return it from every command route
2. Return the outcome from `do()`

### Option 1 (SELECTED): Capture the outcome on a `CommandSlice` and return it from every command route

The `do()` override records `CommandOutcome(event_ids, position)` on the `CommandSlice` between `execute()` and `save()`, and returns the slice as before. Routes return `CommandResponse(event_ids, position)` with 201, or an empty 204 when `position` is `None`.

#### Consequences

- Adopted because: callers get the append position that read-your-writes waits on.
- Adopted because: callers get the ids of the events their command recorded, to use in later requests.
- Adopted because: `do()` keeps its `-> TSlice` signature, and the capture lives in the one existing process-wide override instead of in every slice.
- Adopted because: success looks the same for every command (201, or 204 for a no-op), so a client doesn't need to know which command it called.
- Adopted despite: the outcome is state on the slice, with a shared class-level default that `do()` replaces per instance.
- Adopted despite: a slice left on bare `Slice` still works but reports an empty outcome, so its route answers 204 for every successful command.
- Adopted despite: the 204 path can't be reached through the API while every slice either emits or raises, so it needs a unit test that drives a silent `CommandSlice` directly.
- Adopted despite: `response_model=` must be set explicitly on each route, because FastAPI can't derive a schema from the `CommandResponse | Response` return union.

### Option 2: Return the outcome from `do()`

The `do()` override returns the `CommandOutcome`, or the slice together with it, instead of the slice alone.

#### Consequences

- Rejected because: it changes `do()`'s `-> TSlice` signature, which breaks the contract of the library's base class and every on-demand view route that relies on `do()` handing the slice back.
- Rejected despite: a route would read the outcome straight from the call, and the slice would carry no outcome state.

## Supporting Material

- The deciding commit, which adds `command.py`, the `do()` override and the 201/204 route template: https://github.com/Midnighter/build-kit-pyeventsourcing/commit/b69a025df2adaee5453caba81470e899381f326e
- The library's `DcbApplication.do()` at the pinned eventsourcing 10.0.0a7, which discards the position `save()` returns: https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0a7/eventsourcing/dcb/application.py#L141-L150
