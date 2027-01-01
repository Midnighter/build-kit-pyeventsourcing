# ADR018 - Carry correlation and causation on the event envelope

- Date: 2026-08-15
- Status: ACCEPTED
- Amended by [ADR030 - Build automations as downstream DCB policies that stop on errors](adr030-build-automations-as-downstream-dcb-policies-that-stop-on-errors.md), 2026-12-31: The event processor now sets correlation_id and causation_id from the trigger, so automations no longer store them on a ledger entry.
- Author: Moritz E. Beber

## Decision

Every recorded event carries `correlation_id`, `causation_id` and `created_at` in `TaggedEvent.metadata`, on the envelope rather than in the `Decision`. They sit next to the `traceparent` that `do()` already writes to the same metadata (ADR009), and complement it rather than replace it: the ids are permanent and always present, while a trace lasts only as long as the collector keeps it. One shared `metadata.py` seeds these keys in two places only: a pure ASGI `MetadataMiddleware` for each HTTP request, and the application's `do()` for each command. Slices and routes never touch metadata.

## Context

This decision follows from adopting OpenTelemetry (ADR009). Automation slices needed to know which flow a trigger event belonged to and what caused it, and a trace cannot tell them. A projection thread inherits no contextvars, so its spans only link to the producer. A trace also lasts only as long as the collector keeps it, is off unless an exporter is configured, and cannot name a stored event. The information had to travel with the event itself.

Automations already passed some of it along (7b90a21). They forwarded a trigger's `correlation_id` when it had one and set `causation_id` to the trigger's uuid. But nothing created a `correlation_id` when an HTTP request arrived, and `drain()` retried orphaned commands with empty metadata, so a retry started a new flow.

pyeventsourcing 10.0.0a7 introduced the event envelope, `TaggedEvent`. Its `metadata` defaults from a contextvar and round-trips through the store, which made it easy to add these keys without changing any event schema. They have to be present from a project's first event, because ids cannot be added afterwards to events already written.

The rules that follow:

- A client-supplied `correlation_id` is sanitised, and an unusable one is replaced outright. `causation_id` is always derived locally, so every `causation_id` resolves to an event in the project's own log, and a root HTTP command has none.
- `created_at` is set per command in explicit UTC, independent of `TZINFO_TOPIC`.
- `MetadataMiddleware` must be pure ASGI, because `BaseHTTPMiddleware` runs the endpoint in a separate task and the contextvar never reaches the route.
- The automation ledger stores the causal ids on each entry, not a `traceparent`, so retries stay in the original flow.
- Both spans set a `correlation_id` attribute, so traces and the event log can be joined in both directions.

## Options

1. (SELECTED) Carry the ids in envelope metadata, seeded centrally by `metadata.py`
2. Keep the prior state: automations forward the ids they find on a trigger

### Option 1 (SELECTED): Carry the ids in envelope metadata, seeded centrally by `metadata.py`

`correlation_id`, `causation_id` and `created_at` go in `TaggedEvent.metadata`. `MetadataMiddleware` and `{ProjectName}App.do` seed them, and automations read them off the trigger envelope and store them on their ledger entry. Adding another key later is a one-line change in `metadata.py`; the principal keys (884d9eb) were added that way, with the auth dependency as a third seeding point.

#### Consequences

- Adopted because: every event in a flow carries the same `correlation_id`, starting with the HTTP request that began it, and every `causation_id` names a real event in the log.
- Adopted because: the ids are permanent and present whether or not tracing is on, yet can still be joined with traces.
- Adopted because: no event schema changes and no slice code is involved.
- Adopted despite: one more shared runtime module that every project must have from setup, plus middleware that silently fails if written as `BaseHTTPMiddleware`.
- Adopted despite: the ids cannot be queried or used in an append condition.

### Option 2: Keep the prior state: automations forward the ids they find on a trigger

An automation copies the trigger's `correlation_id` forward when present and sets `causation_id` to the trigger's uuid. Nothing else seeds metadata.

#### Consequences

- Rejected because: a flow that starts at an HTTP route has no `correlation_id`, so nothing ties it together.
- Rejected because: `drain()` retries with empty metadata, so a recovered command loses its flow and cause.
- Rejected despite: it needs no middleware and no shared module.

## Advice

- Carry trace, correlation and causation ids as event metadata, as described in the chapter "Handling Metadata" (Dilger, 2025) - Martin Dilger, author

## Supporting Material

- Deciding commit, "feat: explicitly deal with event metadata": https://github.com/Midnighter/build-kit-pyeventsourcing/commit/4fd50f9b1c1a897caadccffb57734d551d16ca1f
- Prior state, automations forwarding causation: https://github.com/Midnighter/build-kit-pyeventsourcing/commit/7b90a21463d760df17b224bb7196a9e1371d6d39
- Principal keys added through `metadata.py`: https://github.com/Midnighter/build-kit-pyeventsourcing/commit/884d9eb8260f37389c0f54ad5171bb721657805b
- `metadata.py` reference restored from course-subscriptions-app: https://github.com/Midnighter/build-kit-pyeventsourcing/commit/f7a112c4d6e94abfe9425cd71fecd5f95ed98b4c
- Origin in course-subscriptions-app, "feat: carry correlation, causation, and created_at on every event": https://github.com/Midnighter/course-subscriptions-app/commit/bf13043
- Rationale in the kit, *Event metadata*: https://github.com/Midnighter/build-kit-pyeventsourcing/blob/884d9eb8260f37389c0f54ad5171bb721657805b/templates/root/CLAUDE.md
- Module and tests: https://github.com/Midnighter/build-kit-pyeventsourcing/blob/f7a112c4d6e94abfe9425cd71fecd5f95ed98b4c/templates/build-kit/references/metadata.md
- pyeventsourcing 10.0.0a7, DCB and `TaggedEvent`: https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0a7/docs/topics/dcb.rst
- Dilger, M. (2025). *Understanding eventsourcing: Planning and implementing scalable systems with eventmodeling and eventsourcing*. Leanpub. https://web.archive.org/web/20261220211123/https://leanpub.com/eventmodeling-and-eventsourcing
