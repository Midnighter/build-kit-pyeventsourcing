# ADR025 - Mint a creating command's id in the backend and verify client ids

- Date: 2026-12-28
- Status: ACCEPTED
- Supersedes [ADR019 - Take a creating command's id from the client in the body](adr019-take-a-creating-commands-id-from-the-client-in-the-body.md)
- Author: Moritz E. Beber

## Decision

The backend decides every new id: a creating command's route mints it with `uuid4()`, passes it to the slice for the boundary tag and the decision, and returns it by name in the 201 body. The body holds only that id, because the append position is a protocol concern and travels in a header (ADR014, ADR027). A command that names an id already in use takes it from the client, and the slice verifies that events carry that id before any domain rule, raising `NotFoundError`, which the route maps to 404. The skill guides how to verify rather than fixing one rule.

## Context

ADR019 took a creating command's id from the client because the command response had no field for a minted id and a retry with the same id hit the command's guard. Both reasons have since changed. The migration to eventsourcing 10.0.0b5 removes `event_ids` from the response (ADR026), so the response model is rewritten anyway, and a required idempotency key (ADR029) lets a client retry a creating command without recording it twice under two ids. Meanwhile nothing checks the ids a client sends, so a command can record an event under an id that no earlier event carries, and a client that picks ids can collide with or guess another client's ids.

Verification has to fit how eventsourcing 10.0.0b5 reads a slice's events. `DcbRepository.advance()` reads every event that matches any selector in the slice's consistency boundary, passes each one to the slice's `@event` handlers, and keeps only a head position. It does not report how many events matched or which selector matched them. Two things follow. A query that reads only the rule's own events is empty for a known id until the rule first applies: `SubscribeStudent` reading only `StudentSubscribed` matches nothing for a registered student's first subscription. And because the selectors are combined, "the query returned any events" proves nothing when the command names several ids: with a known student id and an unknown course id, the student's events still match. A slice therefore records in its `@event` handlers which ids it saw.

The right check depends on what an unknown id would break, so the skill offers guidance instead of one rule. The builder picks one of these, states it in the slice's docstring, and tests the refusal:

- The rule already reads an event that every use of the id starts with, often the creating command's event: the slice's own query is the check, at no extra cost.
- The rule's own events can be absent for a known id: add such an event to the query, or read the id's tag once before `do()`.
- The command names several ids: one check per id.
- The id comes from outside this backend, such as a webhook sender's id, or an unknown id is harmless: no check, stated in the docstring.

## Options

1. (SELECTED) The backend mints a creating command's id; client ids are verified, guided per slice
2. Keep client-supplied ids in the body (ADR019)
3. The backend mints a creating command's id; every slice verifies every client id through the creating command's event

### Option 1 (SELECTED): Mint a creating command's id, verify client ids with guidance

A creating route mints the id, the request model has no id field, and the route's response model returns it, as in `{"courseId": "…"}`, while the position goes in a header like every command's. Path ids are typed `UUID`, so a malformed one answers 422 before the slice runs. Ids an external system assigned stay in the body as the sender gave them.

#### Consequences

- Adopted because: the backend controls the format and uniqueness of every new id, and a client can only name ids that events already carry.
- Adopted because: it matches the eventsourcing 10.0.0b5 tutorial, which mints `dog_id` in the application before the command runs and returns it with the position.
- Adopted because: each slice verifies in the way that fits its rule, without forcing extra reads or boundary changes where they add nothing.
- Adopted despite: every generated creating route changes its request and response shape.
- Adopted despite: a retried creating command is recognised only by its idempotency key, so a creating command is safe to retry only because ADR029 requires one.
- Adopted despite: verification is a judgement per slice, so it can be done badly; the required docstring note and refusal test make the choice reviewable.

### Option 2: Keep client-supplied ids in the body

ADR019 unchanged.

#### Consequences

- Rejected because: clients choose the ids the backend records, and nothing checks the ids they send.
- Rejected despite: a retry with the same id is refused by the command's guard without idempotency keys.

### Option 3: Mint a creating command's id, always verify through the creating command's event

Every slice that takes an id from the client adds the event of the command that created that id to its consistency boundary.

#### Consequences

- Rejected because: it is too rigid; for many slices the rule's own query already proves the id is known, and some ids need no check at all.
- Rejected despite: a single rule is easier to check mechanically.

## Supporting Material

- `DcbRepository.advance()` in eventsourcing 10.0.0b5, which passes every event matching the consistency boundary to the slice and keeps only the head position https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0b5/eventsourcing/application.py#L1496-L1511
- `do()` on `GenericDcbApplication`, the base of `DcbApplication`, in eventsourcing 10.0.0b5, which advances a command slice, executes it and returns only the position https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0b5/eventsourcing/application.py#L1248-L1269
- The eventsourcing 10.0.0b5 tutorial, part 3, minting `dog_id` in `register_dog()` and returning it with the position https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0b5/docs/tutorials/part3.md?plain=1#L133-L135
- ADR019, the record this one supersedes https://github.com/Midnighter/build-kit-pyeventsourcing/blob/62f7becc1afa05164bf0b2cc074663097924fcef/docs/adr/adr019-take-a-creating-commands-id-from-the-client-in-the-body.md
