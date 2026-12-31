# ADR027 - Report a command's position only in a response header

- Date: 2026-12-31
- Status: ACCEPTED
- Amended by [ADR029 - Require idempotency keys on commands](adr029-require-idempotency-keys-on-commands.md), 2026-12-31: A replay of a retried command records nothing yet answers the original 201 with X-Sequence-Position.
- Amends [ADR015 - Offer read-your-writes through position headers and 425](adr015-offer-read-your-writes-through-position-headers-and-425.md)
- Author: Moritz E. Beber

## Decision

A command reports the position its events were appended at in the `X-Sequence-Position` response header, never in a response body. A successful command answers 201 with the header, and its body holds only what ADR025 returns, the minted id of a creating command, or nothing. A command that recorded nothing answers 204 without the header. Views report their position in the same `X-Sequence-Position` header and take the precondition as `X-Sequence-Position-AtLeast`, which replace ADR015's `X-Current-Position` and `X-Position-AtLeast`.

## Context

ADR014 keeps bodies to domain concepts and puts protocol concerns in headers. It named one known break of that rule: since ADR011, the 201 body of a command has carried the append position, which describes the event log's progress, not anything the command is about. ADR026 removed the event ids from that body, which left the position as the body's only protocol field.

The position is the read-your-writes token of ADR015. A client sends it back as `X-Position-AtLeast`, and a view reports the position it reflects in `X-Current-Position`, which it omits when there is no position, because undefined is not "at the beginning". Moving the command's position into a header raises the question of its name. "Current" fits a view, which reports how far it has got, but not a command, which reports where its write landed. Both are positions in the event store's sequence, which is the library's own term: `do()` returns "the sequence position of the last newly recorded event". Naming the headers after that sequence gives commands and views one header that means the same thing on both.

eventsourcing 10.0.0b5 makes the position easy to report. `DcbApplication.do()` returns it as an `int` for a command slice, and returns 0 when the command recorded nothing, so a route needs no captured outcome to set the header. ADR025 rewrites every creating route's response model anyway: its 201 body holds only the minted id, such as `{"courseId": "…"}`.

## Options

1. (SELECTED) Report the position only in a response header, under sequence position names
2. Keep the position in the 201 body
3. Report the position in both the body and a header
4. Report the position only in a response header, under ADR015's names

### Option 1 (SELECTED): Report the position only in a response header, under sequence position names

The route sets `X-Sequence-Position` from the position `do()` returns and answers 201. A creating route's body holds the minted id, and any other command answers with an empty body. When `do()` returns 0, the route answers 204 without the header, as a view omits it when it has no position. The OpenAPI spec declares the header on the 201 of every command route, through a shared declaration like the views' `VIEW_RESPONSES`. Views keep ADR015's behaviour under the new names: `X-Sequence-Position` on the 200, 404 and 425, and `X-Sequence-Position-AtLeast` as the precondition.

#### Consequences

- Adopted because: bodies carry only domain concepts, which closes the break of ADR014 that ADR011 introduced.
- Adopted because: a client reads the position from one header on a command and on a view, and sends it back as `X-Sequence-Position-AtLeast`.
- Adopted because: the header names say what the number is, a position in the event store's sequence, in the library's own words, whether it marks a write or a view's progress.
- Adopted because: a non-creating command's response has no body schema at all, so no response model exists only to carry a protocol field.
- Adopted despite: every generated command response changes its shape again, and a client that read `position` from the body has to read the header instead.
- Adopted despite: renaming ADR015's headers breaks every client that already polls views with `X-Position-AtLeast` or reads `X-Current-Position`.
- Adopted despite: a header the route sends but the spec omits is invisible to generated clients, so each command route has to declare it on its 201.
- Adopted despite: a browser client on another origin can only read the header when the server lists it in `Access-Control-Expose-Headers`.

### Option 2: Keep the position in the 201 body

The status quo after ADR026: `CommandResponse` carries `position`, and a creating route's response adds the minted id.

#### Consequences

- Rejected because: the body keeps a protocol concern, against ADR014, and every command needs a response model only to carry it.
- Rejected despite: the position stays visible in the body, where any client and any browser tool sees it without header configuration.

### Option 3: Report the position in both the body and a header

The route sets the header and also returns `position` in the body.

#### Consequences

- Rejected because: it keeps the break of ADR014 and adds a second place for the same value, which clients may read inconsistently.
- Rejected despite: clients that read the body keep working while others move to the header.

### Option 4: Report the position only in a response header, under ADR015's names

A command sets `X-Current-Position`, and views keep `X-Current-Position` and `X-Position-AtLeast` unchanged.

#### Consequences

- Rejected because: "current" describes how far a view has got, not where a command's write landed, so one name would mean two things.
- Rejected despite: view clients and their polling code stay unchanged.

## Supporting Material

- `DcbApplication.do()` in eventsourcing 10.0.0b5, which returns "the sequence position of the last newly recorded event" for a command slice https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0b5/eventsourcing/application.py#L1235-L1269
- `POPODcbRecorder.append()` in eventsourcing 10.0.0b5, which returns 0 when there are no events to append https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0b5/eventsourcing/popo.py#L424-L460
- ADR014, which names the command body's position as the known break of its rule https://github.com/Midnighter/build-kit-pyeventsourcing/blob/7969ed4cbfd90f55b0e3894cd0c5e625f615daf6/docs/adr/adr014-keep-query-parameters-and-bodies-to-domain-concepts.md
- ADR015, the read-your-writes headers this record amends https://github.com/Midnighter/build-kit-pyeventsourcing/blob/7969ed4cbfd90f55b0e3894cd0c5e625f615daf6/docs/adr/adr015-offer-read-your-writes-through-position-headers-and-425.md
- The Fetch standard on `Access-Control-Expose-Headers` (Internet Archive snapshot of 2026-12-24) https://web.archive.org/web/20261224143911/https://fetch.spec.whatwg.org/#http-access-control-expose-headers
