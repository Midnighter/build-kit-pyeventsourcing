# ADR006 - Run automations as a projection with a ledger

- Date: 2026-08-03
- Status: SUPERSEDED
- Superseded by [ADR030 - Build automations as downstream DCB policies that stop on errors](adr030-build-automations-as-downstream-dcb-policies-that-stop-on-errors.md), 2026-12-31: Replaces the ledger with a DownstreamDcbPolicy that appends the command's events and the trigger's tracking in one append and stops on errors instead of parking them.
- Author: Moritz E. Beber

## Decision

The build-automation skill implements an Event Modeling automation slice as a pyeventsourcing `Projection` under a runner, whose `TrackingRecorder` view is both the automation's input state and its ledger of unfinished work. On each trigger event the projection writes the ledger entry and its tracking position atomically, then fires the command through an injected port; the command's own emitted event comes back through the same subscription and removes the entry, and a `drain()` before the runner starts re-fires whatever the ledger still holds.

## Context

An automation slice reacts to events and fires a command, so it is a state-change slice driven by a policy instead of an HTTP route. The kit targets eventsourcing `~=10.0.0a7` with a `DcbApplication`, where reacting to events means a `Projection` whose runner subscribes to the application and resumes strictly after `max_tracking_id`.

Three properties of that library version shaped the design. `ProjectionRunner` constructs `projection_class(view=view)` and never passes the application, so a projection has no path to the write side of its own. An exception escaping `process_event` kills the runner's processing thread for good, so a routine domain `ValueError` from the command would stop the whole automation. And once the tracking position of a trigger is written, that event is never redelivered, so a command that fails after its trigger was tracked is lost unless something else remembers it.

The design therefore needs a record of work started but not finished, that survives restarts, and that the automation reads back. The view the projection already keeps is that record. Writing the entry first and firing second leaves a lingering entry as the observable sign that a command did not land; the reverse order "trades a stuck entry for a lost command".

On 2026-08-14 (bba1d97) building with the skill showed that a ledger which is catching up may fire for outdated entries: after a crash between a command's success and the processing of its emitted event, the entry looks orphaned, `drain()` re-fires it, and the command's own idempotency guard refuses. The `already_applied` port was added within this decision to tell that case apart from a command that never landed.

## Options

1. (SELECTED) Projection with a ledger: record entry and tracking, then fire the command through an injected port

### Option 1 (SELECTED): Projection with a ledger

The automation is a `Projection` under a `BaseProjectionRunner` subclass, because the stock `ProjectionRunner` cannot inject the command port. Its `topics` list the trigger event and the event the command emits. `process_event` calls `view.add_entry(entry, tracking)` and then `_fire`, which runs the command port inside `put_metadata_in_context` with the trigger's `correlation_id` and its uuid as `causation_id`. The emitted event's branch calls `view.remove_entry`, and every other branch writes tracking alone.

`_fire` catches every exception from the command port and logs it, leaving the entry behind instead of killing the processing thread. `create_runner()` closes the command port over the application and calls `projection.drain()` before constructing the runner, to re-fire entries whose trigger already lies behind `max_tracking_id`. Entries carry an `attempts` count, and past `MAX_ATTEMPTS` they stay parked in the view for inspection. When the model defines a failure event, the projection records it through a second optional port, and its returning event drives the retry as ordinary event processing; the slice that records it uses a boundary that never matches, because the same entity may fail more than once. A third optional port, `already_applied`, recognizes the command's own idempotency guard, so `_fire` logs that case at info instead of as a failure, and the redelivered emitted event drains the entry.

No alternative was considered.

#### Consequences

- Adopted because: a command that did not land leaves a visible entry in the ledger instead of disappearing, and `drain()` re-fires it after a restart, even though its trigger lies behind `max_tracking_id`.
- Adopted because: a failing command is logged and left in the ledger, so it cannot kill the runner's processing thread and stall every later event.
- Adopted because: the injected command port lets acceptance tests call `process_event` directly with a recording fake, with no application, runner or background thread.
- Adopted because: wrapping the command in `put_metadata_in_context` carries `correlation_id` and `causation_id` forward where no human is involved.
- Adopted despite: the stock `ProjectionRunner` cannot be used, so every automation needs its own runner subclass and a `create_runner()` that closes the ports over the application.
- Adopted despite: the recovery machinery is extensive and easy to get wrong: `drain()`, attempt counting and parking, an optional failure event whose slice needs a boundary that never matches, and later the `already_applied` port.
- Adopted despite: commands are delivered at least once across restarts, because `drain()` re-fires entries whose command may already have succeeded; each command needs its own idempotency guard for that case.
- Adopted despite: parked entries stay in the ledger until someone inspects them; nothing resolves them on its own.

## Advice

- Run projections as a separately orchestrated process, supervised and monitored as its own unit of deployment: the newer subscriptions pull directly from an application's database, so processes can be decoupled, and a projection runner exits when it hits an error in its policy. If one process must do everything, start the projections in FastAPI's `lifespan`. - John Bywater, author of the eventsourcing library, 2026-07-07
- A projection holds its own instance of a view and updates the view's persisted state reliably, with tracking records, from the subscription to the write model. The interface layer can instantiate as many instances of the view as it wants, call its query methods, and wait for its tracked position to reach the position a command returned, to avoid presenting stale views. - John Bywater, author of the eventsourcing library, 2026-07-07

## Supporting Material

- The build-automation skill as first written, in commit 7b90a21 https://github.com/Midnighter/build-kit-pyeventsourcing/blob/7b90a21463d760df17b224bb7196a9e1371d6d39/templates/.claude/skills/build-automation/SKILL.md
- Commit bba1d97, "fix: account for already applied events", which adds the `already_applied` port https://github.com/Midnighter/build-kit-pyeventsourcing/commit/bba1d970b080c77bb2835cd741caba63720e5e4d
