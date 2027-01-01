# ADR031 - Trace automations around their policy and the save

- Date: 2026-12-31
- Status: ACCEPTED
- Amends [ADR009 - Adopt OpenTelemetry](adr009-adopt-opentelemetry.md)
- Author: Moritz E. Beber

## Decision

An automation's `policy()` runs inside `consumer_span`, and the command it executes runs inside `command_span`, which stamps the `traceparent` on the events the command triggers. `{ProjectName}App.save()` opens a span on every save: `save {SliceName}` when it receives a slice, and `checkpoint {processor}` when a processor saves only its tracking position. A processor's save is a separate trace from its consumer span, and the two are joined by the `correlation_id` attribute.

## Context

ADR009 wrapped each projection's and automation's `process_event` in a consumer span and opened the command span in `{ProjectName}App.do()`. ADR030 makes every automation a `DownstreamDcbPolicy`, and that breaks both hooks. The library's `process_event` is marked `@final`, and pyrefly's default preset rejects overriding it. An automation also never calls `do()`: `process_event` calls `policy()`, which executes the command, and then saves the returned slice with the tracking position itself.

A span around `policy()` cannot cover the save. `process_event` calls `self.app.save()` only after `policy()` has returned, so the span has ended by then, and the save runs with no current span. A command span opened inside `policy()` is a child of the consumer span, but the save starts a trace of its own. No supported hook wraps both calls: the processor's loop that calls `process_event` is private, and `metadata_policy()` runs before it rather than around it. The event metadata still holds the trigger's `correlation_id` during the save, because the processor puts it into context around the whole of `process_event`.

Metadata is attached to an event when the event is triggered, not when it is saved. The `traceparent` therefore has to be in context while `execute()` runs inside `policy()`, which is where `command_span` puts it.

`save()` receives a slice, or `None` when `policy()` returned nothing, and a tracking position only from a processor. When `policy()` returns `None`, the save appends the tracking position alone, which ADR030 accepts as a cost of every ignored event.

## Options

1. (SELECTED) Span `policy()` and the command, and span every save
2. Override the `@final` `process_event`
3. Do not observe automations

### Option 1 (SELECTED): Span `policy()` and the command, and span every save

`consumer_span` wraps `policy()`, linked to the span that wrote the trigger event, as ADR009 describes. `command_span` wraps `execute()` inside it. `{ProjectName}App.save()` gains an override that opens a span around the library's `save()` on every call and names it after what is saved, so that both names stay few and bounded:

| Save | Span name | Place in the trace |
| --- | --- | --- |
| A route command, through `do()` | `save ConfirmOrder` | child of the command span |
| A processor's command slice | `save ConfirmOrder` | root of its own trace |
| A processor's tracking position alone | `checkpoint ConfirmOrderWhenPaid` | root of its own trace |

When a tracking position is passed, the span also carries the processor's name, which is the tracking position's context name, as an `eventsourcing.processor` attribute, so a processor's save of a slice can be told apart from a route's save of the same slice. Every save span carries the `correlation_id` attribute from the metadata in context.

#### Consequences

- Adopted because: it uses only hooks the library lets us override, so the library's `process_event` still appends the command's events and the tracking position in one append, and still stops the processor on any error.
- Adopted because: it follows the library author's advice to instrument the save by overriding `save()` (see Advice).
- Adopted because: events triggered by an automation's command carry a `traceparent`, so their own consumers link back to the automation.
- Adopted because: the override has no condition, and `checkpoint` spans make tracking-only appends visible instead of leaving them out of the traces.
- Adopted despite: each processed event produces two traces, the decision and the save, which a reader joins by `correlation_id` rather than seeing as one tree.
- Adopted despite: an automation that ignores most of its triggers writes a near-empty `checkpoint` trace for each of them.
- Adopted despite: every route command gains a save span that mostly repeats its `DcbRecorder.append` span.
- Adopted despite: instrumentation sits in three places instead of one: `policy()`, the command span inside it, and the `save()` override, and `application.py` gains a second written-once override next to `do()`.

### Option 2: Override the `@final` `process_event`

A shared base class for automations overrides `process_event`, opens the consumer span, puts the `traceparent` into the metadata context, and calls the library's `process_event`. `policy()` and `save()` carry no instrumentation.

#### Consequences

- Rejected because: pyrefly's default preset rejects overriding a `@final` method, so the override needs a suppression comment.
- Rejected because: the override must always call the library's method and never catch an exception, or it breaks the one-append guarantee and the stop-on-error behaviour ADR030 relies on. A later library release could also change `process_event` underneath it.
- Rejected because: it goes against the library's contract and against its author's advice to stay within what the library supports.
- Rejected despite: one span covers the read, the decision and the append, in one trace.
- Rejected despite: instrumentation lives in one place, and ADR009's consumer span around `process_event` stays true as written.

### Option 3: Do not observe automations

Automations carry no spans. Only the HTTP path, commands run through `do()`, and the event store are traced.

#### Consequences

- Rejected because: ADR009 decided that generated projects collect telemetry, including the processors that consume events, and an automation has no HTTP surface that would show a failure any other way.
- Rejected despite: no override and no span code for automations at all.

## Advice

- The save can be instrumented by subclassing `DcbApplication` and overriding `save()`, though a supported instrumentation hook in the library might be better. - John Bywater, author of the eventsourcing library, 2026-12-28

## Supporting Material

- eventsourcing 10.0.0b5 source: `GenericDownstreamDcbPolicy.process_event`, marked `@final`, which calls `policy()` and then saves the returned slice with tracking https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/projection.py#L293-L304
- eventsourcing 10.0.0b5 source: the event-processing loop, which puts the metadata from `metadata_policy` into context around `process_event` https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/projection.py#L578-L618
- eventsourcing 10.0.0b5 source: `DcbApplication.save()`, which takes a slice or `None` and an optional tracking position https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/application.py#L1271-L1283
