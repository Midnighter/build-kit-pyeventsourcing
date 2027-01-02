# ADR030 - Build automations as downstream DCB policies that stop on errors

- Date: 2026-12-31
- Status: ACCEPTED
- Supersedes [ADR006 - Run automations as a projection with a ledger](adr006-run-automations-as-a-projection-with-a-ledger.md)
- Amends [ADR018 - Carry correlation and causation on the event envelope](adr018-carry-correlation-and-causation-on-the-event-envelope.md)
- Author: Moritz E. Beber

## Decision

Every automation is a `DownstreamDcbPolicy`: its `policy()` advances and executes the command slice and returns it, and the library's `process_event` appends the command's events and the trigger's tracking position in one append. The ledger and its recovery machinery go. Errors follow the library: a domain refusal returns `None` or a failure slice and tracking advances, while any other error stops the processor without writing tracking, so the supervisor rebuilds it, the event replays, and repeated failures without progress raise an alert.

## Context

ADR006 built automations as a `Projection` with a ledger because eventsourcing 10.0.0a7 gave a projection no path to the write side, an exception in `process_event` killed the runner for good, and a tracked trigger was never redelivered. The ledger, `drain()`, attempt counting, the `already_applied` port and a subscription to the command's own emitted event made up most of the build-automation skill.

eventsourcing 10.0.0b5, which the kit adopted on 2026-12-31, removes those reasons. `GenericDownstreamDcbPolicy` holds a downstream DCB application, and its `@final` `process_event` saves the slice `policy()` returns together with the tracking position, so a trigger is never consumed without its command's events landing. `EventProcessor` sets `correlation_id` and `causation_id` from the trigger, which the ledger did by hand under ADR018. The library has no dead-letter mechanism: an exception escaping `policy()` stops the processor without writing tracking, so the event is delivered again when the processor is rebuilt.

Our tests on b5, under POPO and under UmaDB 0.8.7 across processes, showed:

- A domain refusal recorded its failure event and advanced tracking.
- A transient error stopped the processor without writing tracking, and a rebuilt processor confirmed the order exactly once.
- Of two processes running one automation, the second died on `IntegrityError`, and no command fired twice.
- `EventProcessor` set `correlation_id` and `causation_id` on the command's events without help from the policy.

## Options

1. (SELECTED) A `DownstreamDcbPolicy` that stops on errors and alerts
2. Port the ledger to a `ReadModelPolicy`
3. A `DownstreamDcbPolicy` with a dead-letter path

### Option 1 (SELECTED): A `DownstreamDcbPolicy` that stops on errors and alerts

Each automation subclasses `DownstreamDcbPolicy`. Its `policy()` reads the trigger, advances the command slice, executes it and returns it, and the library appends the command's events with the tracking position. The automation is one slice: it holds what it reads to find its work, its subscription to trigger events and its tracked position, any call with side effects to an external system, and the command it issues with the results, which lives in the slice's package next to the policy. A domain refusal returns `None`, or a failure slice when the model defines a failure event, and tracking advances. Any other error escapes, stops the processor without writing tracking, and the supervisor or the worker's orchestrator (ADR028) rebuilds it, so the event replays. Repeated failures at the same position raise an alert. Exactly one instance runs per automation.

#### Consequences

- Adopted because: the command's events and the trigger's tracking land in one append, so a trigger is never consumed without its command and nothing needs to remember unfinished work.
- Adopted because: the skill loses the ledger, `_fire`, `drain()`, attempt counting, the command port, `_causation_metadata` and the subscription to the emitted event.
- Adopted because: it uses only what the library supports, as its author advised (see Advice).
- Adopted because: a second copy of an automation dies on `IntegrityError` instead of firing the command again.
- Adopted despite: a poison event halts its automation, and every later trigger waits, until someone fixes the bug.
- Adopted despite: external calls stay at least once, so each must be idempotent to be effectively exactly once.
- Adopted despite: every ignored event still costs an append to record its tracking position, until the library checkpoints those at intervals, as a TODO in its source plans.

### Option 2: Port the ledger to a `ReadModelPolicy`

The ADR006 design carried over to b5: the automation is a `ReadModelPolicy` whose read model is the ledger, fires its command through a port, and keeps `drain()`, attempt counting and parking.

#### Consequences

- Rejected because: it keeps most of the recovery machinery that the library now makes unnecessary.
- Rejected because: an in-memory ledger runs in every API process (ADR028), so each replica fires every command once.
- Rejected because: `drain()` still re-fires commands that may already have succeeded, so each command keeps needing its own guard against that.
- Rejected despite: a failing command is parked after `MAX_ATTEMPTS`, so a poison event does not halt the automation.
- Rejected despite: it is the closest to the existing skill and its known behaviour.

### Option 3: A `DownstreamDcbPolicy` with a dead-letter path

Option 1, plus a path that records an event the policy keeps failing on and advances past it. One variant also parks later events that share a tag with a dead-lettered one, so they do not overtake it.

#### Consequences

- Rejected because: the library has no dead-letter mechanism, so the kit would design, build and maintain one of its own.
- Rejected because: skipping an event lets the automation act on later events out of order, and parking by tag to prevent that needs more design. Issue #2 tracks it.
- Rejected despite: a poison event would not halt the automation for every other trigger.

## Advice

- Lean into the new arrangements and drop the ledger, and keep the build kit to what the library supports rather than adding nice-to-haves. There is no dead-letter mechanism and processors stop dead on an error by default, so restart on transient errors in a try/except loop and alert on errors that recur until a bug is fixed. Run exactly one supervised instance per processor. An idempotent external call makes at-least-once delivery effectively exactly-once. - John Bywater, author of the eventsourcing library, 2026-12-28

## Supporting Material

- Issue #2, "Dead letters for automations, with optional per-tag blocking" https://github.com/Midnighter/build-kit-pyeventsourcing/issues/2
- eventsourcing 10.0.0b5 source: `GenericDownstreamDcbPolicy`, whose `@final` `process_event` saves the slice `policy()` returns together with tracking, with a TODO to checkpoint ignored events only at intervals https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/projection.py#L195-L320
- eventsourcing 10.0.0b5 source: `metadata_policy`, which sets `correlation_id` and `causation_id` from the trigger https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/projection.py#L69-L83
- eventsourcing 10.0.0b5 source: the event-processing loop, which applies `metadata_policy` around `process_event` and stops the processor on any exception https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/projection.py#L578-L618
