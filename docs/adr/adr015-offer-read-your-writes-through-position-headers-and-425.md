# ADR015 - Offer read-your-writes through position headers and 425

- Date: 2026-08-14
- Status: ACCEPTED
- Amended by [ADR027 - Report a command's position only in a response header](adr027-report-a-commands-position-only-in-a-response-header.md), 2026-12-31: Moves a command's position from the body into a header and renames the headers to X-Sequence-Position and X-Sequence-Position-AtLeast.
- Author: Moritz E. Beber

## Decision

Every view response reports the position it reflects in an `X-Current-Position` header, and every view accepts an optional `X-Position-AtLeast` request header, answering an empty `425 Too Early` while it has not reached that position. The client polls on its own interval; the route answers immediately and never waits. This contract lives once per project in the shared `view.py` module.

## Context

Since ADR011, a successful command answers 201 with the `position` its events were appended at. That number alone did not let a client read its own writes: a view gave no sign of how far it had got. Materialized views are updated by projection threads in the API process, so a read right after a write can be stale. Before this decision the materialized-view reference said outright that staleness and genuine absence "both read as 404", and told builders not to add retry or backoff logic the slice did not ask for. A client that had just created an entity could be told it did not exist.

Both kinds of view already know their position without new plumbing. An on-demand view has `last_known_position`, which `repository.advance()` sets to the store head, so it is on the same scale as a command's `position` and caught up by construction. A materialized view has its tracking recorder's `max_tracking_id(context_name)`. Either may be `None`: an empty store, or a projection that has processed nothing yet.

The kit's API rules also shaped the answer. Routes are `async def`, the eventsourcing library's `wait()` blocks the calling thread, and the kit's addressing scheme makes the URL name the resource (ADR012). Query parameters and bodies carry only domain concepts (ADR014), so a position that is no domain concept had to travel somewhere else.

## Options

1. (SELECTED) Position headers with a 425 precondition, client polls
2. Keep the status quo: views report no position
3. Wait server-side in the route until the view reaches the position

### Option 1 (SELECTED): Position headers with a 425 precondition, client polls

Views send `X-Current-Position` on the 200, the 404 and the 425, and omit it when the position is `None` rather than sending `0`, because undefined is not "at the beginning". A view that has not reached `X-Position-AtLeast` answers an empty 425, checked before the 404: a caller polling for an entity it just created would otherwise be told it does not exist and stop, so staleness outranks absence. Without the request header, a route behaves as before. Views send `Cache-Control: no-store`, so no cache can replay a 200 to a caller whose precondition was never met. On-demand views keep the check even though it always passes, so a client can poll any view without knowing which kind it is. The OpenAPI spec declares the header on every documented response, and `tests/unit/test_view.py` pins that, since no request-level test would catch a header the spec omits.

#### Consequences

- Adopted because: a client can tell a stale read from a settled one, and staleness from absence, using the `position` it already holds from the command.
- Adopted because: the route never blocks, so no event loop sleeps and no threadpool worker is pinned per waiting client.
- Adopted because: query parameters and bodies stay about domain concepts (ADR014). The precondition is a conditional request in the same family as `If-None-Match`, so it leaves the addressing scheme and the cache key alone, and no existing body had to be wrapped in an envelope.
- Adopted despite: every client that wants to read its own writes needs a polling loop and has to choose its own interval.
- Adopted despite: `Cache-Control: no-store` gives up HTTP caching of every view.
- Adopted despite: a caller that omits `X-Position-AtLeast` still cannot tell staleness from absence on a materialized view.
- Adopted despite: every project carries `view.py` and its tests, and every view route repeats the precondition check, even on-demand views where it always passes.

### Option 2: Keep the status quo: views report no position

Views answer as before: no position header, no precondition, and a stale read of a materialized view looks the same as a missing entity.

#### Consequences

- Rejected because: a client that has just written cannot tell a stale read from a settled one, and a freshly created entity can read as 404, which tells a caller it does not exist.
- Rejected despite: views stay as small as the templates were, with no shared view module, extra headers or tests in every project.

### Option 3: Wait server-side in the route until the view reaches the position

The route takes the caller's position and blocks until the view has reached it, using the tracking recorder's `wait()` that the eventsourcing library already provides.

#### Consequences

- Rejected because: it blocks the server. `wait()` sleeps the calling thread, which in an `async def` route is the event loop, and even handed to a threadpool it pins one worker per waiting client.
- Rejected despite: the library already supports it, and a client would get its answer in one request without a polling loop.
- Rejected despite: John Bywater advised exactly this wait (see Advice). The kit keeps his idea that the position a command returns is the token for reading one's own writes, but moves the waiting to the client.

## Advice

- A projection holds its own instance of a view and updates the view's persisted state reliably, with tracking records, from the subscription to the write model. The interface layer can instantiate as many instances of the view as it wants, call its query methods, and wait for its tracked position to reach the position a command returned, to avoid presenting stale views. - John Bywater, author of the eventsourcing library, 2026-07-07

## Supporting Material

- The commit that introduced the position contract: https://github.com/Midnighter/build-kit-pyeventsourcing/commit/e829586a06daa291088c7b1bfbb584887c78e9a6
- RFC 8470, section 5.2, which defines `425 Too Early` (Internet Archive snapshot of 2026-12-30): https://web.archive.org/web/20261230174250/https://www.rfc-editor.org/rfc/rfc8470.html#section-5.2
- RFC 9110, section 13, on conditional requests such as `If-None-Match` (Internet Archive snapshot of 2026-12-24): https://web.archive.org/web/20261224091122/https://www.rfc-editor.org/rfc/rfc9110.html#section-13
- `TrackingRecorder.max_tracking_id()` and the blocking `wait()` in eventsourcing 10.0.0a7: https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0a7/eventsourcing/persistence.py#L448-L505
- `DcbRepository.advance()` setting `last_known_position` to the store head in eventsourcing 10.0.0a7: https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0a7/eventsourcing/dcb/application.py#L257-L265
