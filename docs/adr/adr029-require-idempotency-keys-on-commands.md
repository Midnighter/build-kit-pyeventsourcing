# ADR029 - Require idempotency keys on commands

- Date: 2026-12-31
- Status: ACCEPTED
- Amends [ADR027 - Report a command's position only in a response header](adr027-report-a-commands-position-only-in-a-response-header.md)
- Author: Moritz E. Beber

## Decision

Every command route requires an `Idempotency-Key` header whose value is a version 4 or version 7 UUID as RFC 9562 defines them, and answers 400 with problem+json when the key is missing or is not such a UUID. The key becomes a tag on the command's events, `idempotency:{key}`, which the slice's consistency boundary also selects. The same tag is also stamped into each event's metadata, so a handler can tell which of the events it reads that key recorded. Every response echoes the key in an `Idempotency-Key` header. A retry with the same key records nothing and answers like the original: 201, or 202 for a webhook, with the position in the `X-Sequence-Position` header, a creating command's minted id in the body, and an empty body for any other command. The same key with a different payload answers 422 `idempotency_key_reused`. An inbound webhook takes no `Idempotency-Key`: it derives its key from the sender's delivery id and the route's path, answers 202, and echoes nothing.

## Context

Under ADR019 a retried create carried the client's id, hit the same boundary tag, and the command's guard refused it. ADR025 mints new ids in the backend, so a retried create now makes a second entity. Domain guards protect some commands on existing entities, but not one that may legitimately repeat, such as adding an item to a cart. The kit generates new projects only, so requiring a header breaks no existing client, whereas an optional key leaves clients that omit it unprotected, warned at most in a server log they never see.

The kit's *pyeventsourcing DCB API quick reference* already makes a command idempotent with a tag in its consistency boundary, because metadata is not queryable and deduplicating on it races. Tags are permanent, so the log records every key with no side table or expiry, but each key also stays there verbatim forever. A free-form key could carry personal data or forge a tag: before authentication scopes tags, the key `alice:k1` would equal the tag principal `alice` later gets for `k1`. A version 4 or 7 UUID rules out both, while versions 1 and 6 embed a node id such as a MAC address, and versions 3 and 5 can be computed from personal data.

The IETF httpapi draft (revision 09) supplies the header name, recommends a UUID, and answers 400 for a missing required key, 422 for a key reused with a different payload, and 409 for a duplicate still in flight. It types the header as a quoted Structured Field String, which RFC 9651 ignores when it fails to parse, yet most clients send keys unquoted. It leaves expiry and the payload fingerprint to the resource; here the fingerprint is a field-by-field match against the original event.

Tests against eventsourcing 10.0.0b5 showed that a retry records nothing and finds the original id, that a reused key with a different payload is refused, and that the second of two concurrent duplicates fails the append condition, so its retry with a fresh slice replays the first instead of answering 409. A replay records nothing, so `do()` returns 0 and ADR027 would answer 204, and `save()` overwrites the slice's `last_known_position` with that 0. A retrying client needs the original 201 and a position for reading its own write, so the slice keeps its read position from inside `execute()` for the `X-Sequence-Position` header. The same tests showed that tags alone cannot recognise a retry of a command on an existing entity. An `@event` handler in 10.0.0b5 receives the event's fields and metadata, never its tags. A command that adds an item to a cart reads every item event of that cart together with the event under its key, so a retry of the second of two identical adds looked like any earlier add and recorded a third. With the key's tag also in the metadata, the retry replayed. A creating command never had the problem, because its freshly minted entity tag matches nothing, so the only event it reads is the one under its key.

A webhook sender names each delivery with an id in its own format, which is untrusted text that must not reach a tag, and it judges a delivery by the status code alone. A webhook answers 202 rather than 201 under the kit's *Command outcomes*, because it records the external event and the domain's command runs later, in an automation, so a redelivery answers 202 too. Each webhook route's path is unique within the server, so it can namespace those ids. Automations are deduplicated by their tracking position and need no key. Once authentication provides a principal, tags are scoped as `idempotency:{principal_id}:{key}`.

## Options

1. (SELECTED) Required on every command route
2. Optional on every command route, with a warning logged
3. No idempotency keys

### Option 1 (SELECTED): Required on every command route

A shared `idempotency.py` provides one header dependency for every command route and a slice mixin whose `key_tags()` and `key_selectors()` return the key's tag and selector. The dependency parses the header leniently: it accepts a quoted Structured Field String, as revision 09 of the draft requires, or the same characters without quotes. It then requires the text form of an RFC 9562 UUID with version 4 or 7 and the RFC 9562 variant, and normalises it to lowercase, so `"8E03…"` and `8e03…` are the same key. The mixin's `trigger_event()` stamps the key's tag into the metadata of every event the slice records, and `recorded_under_key()` tells a handler whether the event it is applying carries that stamp. A missing or malformed key answers 400 with problem+json that links the documentation, as the draft shows. Every response echoes the normalised key in an `Idempotency-Key` response header. A slice adds the key's tag and selector to its tags and its boundary, finds the earlier event with `recorded_under_key()`, compares its fields with the request, and either replays, raises `IdempotencyKeyReused`, or runs as usual. A webhook route reads no `Idempotency-Key`. It takes the sender's delivery id, and answers 400 when the id is missing or exceeds 255 characters. It answers 202 where a command answers 201, for a redelivery too. It derives its key as a version 5 UUID of the delivery id in a namespace that is itself the version 5 UUID of the route's path under RFC 9562's URL namespace, so the path and the delivery id stay apart whatever characters either contains. The tag holds the derived UUID, and the response echoes no key.

#### Consequences

- Adopted because: every command is safe to retry, including creates with backend-minted ids and commands no domain guard protects.
- Adopted because: a client that forgets the key learns it from the 400 at once, instead of an operator finding a warning in the logs later.
- Adopted because: a version 4 or 7 UUID can be verified, carries no personal data, and cannot forge another tag or inject into logs.
- Adopted because: the echoed key shows the client which key the server applied.
- Adopted because: a webhook sender keeps its own delivery ids, and since the id is only hashed, nothing it contains reaches a tag, a log or a response.
- Adopted because: a key sent without quotes, as most clients send it, is accepted instead of being silently ignored.
- Adopted because: the key lives in the event log, so replay needs no side table, no expiry policy and no read-then-write race.
- Adopted because: the metadata stamp lets a command on an existing entity recognise its own earlier event among the entity's other events of the same type.
- Adopted despite: renaming a webhook's path changes the keys of its deliveries, so a retry sent across the rename is not recognised.
- Adopted despite: every client must generate a UUID for every command, even where a duplicate would be harmless.
- Adopted despite: a client whose platform only generates other UUID versions must switch to version 4 or 7.
- Adopted despite: the kit departs from RFC 9651, which ignores a field that fails to parse instead of accepting it or answering 400.
- Adopted despite: every slice carries the mixin, and every slice must keep its replay position from inside `execute()` to work around `save()`.
- Adopted despite: every event carries the key's tag twice, in its tags and in its metadata, stored permanently, and a given event in a test must carry both.
- Adopted despite: the payload check covers only the fields the original event recorded, so two requests that differ elsewhere count as the same.

### Option 2: Optional on every command route, with a warning logged

Every command route accepts the key but does not require it. A route that gets none runs the command as an ordinary command, with no key tag and no replay, and logs one warning naming its `operation_id` and the request's `correlation_id`.

#### Consequences

- Rejected because: the warning reaches only an operator, never the client, so a client that omits the key keeps recording duplicates on retry without knowing.
- Rejected because: its benefit, that clients without keys keep working, does not apply to a kit that generates new projects only.
- Rejected despite: clients that never retry need not generate keys, and an operator can still find the clients that skip them.

### Option 3: No idempotency keys

Routes take no key, and commands rely on their domain guards alone, as before ADR025.

#### Consequences

- Rejected because: with backend-minted ids, retried creates make duplicates and nothing can prevent them.
- Rejected despite: slices and routes stay simpler, with no shared module, header or replay branch.

## Supporting Material

- IETF httpapi draft, *The Idempotency-Key HTTP Header Field*, revision 09 of 2026-11-21 https://www.ietf.org/archive/id/draft-ietf-httpapi-idempotency-key-header-09.html
- RFC 9562, *Universally Unique IDentifiers (UUIDs)*, which defines the key's format, versions 4 and 7, and the name-based version 5 for webhooks (Internet Archive snapshot of 2026-12-21) https://web.archive.org/web/20261221181607/https://www.rfc-editor.org/rfc/rfc9562.html
- RFC 9651, *Structured Field Values for HTTP*, section 3.3.3 on Strings and section 2.2 on ignoring a field that fails to parse (Internet Archive snapshot of 2026-12-20) https://web.archive.org/web/20261220182120/https://www.rfc-editor.org/rfc/rfc9651.html
- The kit's rule that a command is made idempotent with a tag in its boundary, not with metadata, in *pyeventsourcing DCB API quick reference* https://github.com/Midnighter/build-kit-pyeventsourcing/blob/7969ed4cbfd90f55b0e3894cd0c5e625f615daf6/templates/build-kit/CLAUDE.md#L74
- eventsourcing 10.0.0b5, `DcbApplication.do()` returning the result of `save()`, and `save()` overwriting `last_known_position` with the append's result https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0b5/eventsourcing/application.py#L1248-L1410
- eventsourcing 10.0.0b5, `AbstractDecision.mutate()` passing a handler the event's fields, and the envelope's `mutate()` putting only its metadata in context, never its tags https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0b5/eventsourcing/domain.py#L56-L125
- eventsourcing 10.0.0b5, `DcbEventStore.append()` building the append condition from the consistency boundary and the read position https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0b5/eventsourcing/persistence/dcb.py#L286-L309
- Related records: ADR002 (DCB), ADR013 (problem+json), ADR018 (correlation id), ADR019 (client-supplied ids, superseded by ADR025), ADR025 (backend-minted ids), [ADR027 - Report a command's position only in a response header](adr027-report-a-commands-position-only-in-a-response-header.md)
