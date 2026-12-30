# ADR014 - Keep query parameters and bodies to domain concepts

- Date: 2026-08-14
- Status: ACCEPTED
- Author: Moritz E. Beber

## Decision

In a generated project's API, query parameters and request and response bodies carry only domain concepts: the filters a reader searches by, the fields a command takes and the shape a view returns. Protocol concerns, which change whether or how the server answers but not what the request is about, travel in HTTP headers. The first such concern is read-your-writes: a view takes `X-Position-AtLeast` and reports `X-Current-Position` in headers (ADR015).

## Context

Two days earlier the kit had shaped its paths around business intentions (ADR012). Search and collection views already took their filters as query parameters (`GET /available-stays?from=…&to=…&guests=2`), and every view's response model was the domain shape itself, a single object or a bare array.

Read-your-writes, added in e829586, needed two numbers on every view route: the minimum position the caller asks for and the position the view reflects. Neither is a domain concept. Both describe the event log's progress, not the entity the caller looks at, so the kit had to decide where they travel. The author's reason for choosing headers was general: query parameters and body content should be about domain concepts.

One body already broke the rule. Since ADR011 (2026-08-11), a successful command has answered 201 with the ids of the events it recorded and the position they were appended at. The kit counted the event ids as domain concepts, treating them like entity ids, but the position is a protocol concern. The break was unintended, and the kit left it in place when it adopted the rule.

Commit e829586 wrote the rule down only for read-your-writes. The project guidance (*View positions*) says that `X-Position-AtLeast` "does not select a different resource": the representation stays the same, and only the server's willingness to answer changes. That makes it "a conditional request, in the same family as `If-None-Match`", which leaves the *API addressing* rules "untouched". The materialized-view reference adds that "the position rides in a header precisely so no existing body shape had to be wrapped in an envelope".

## Options

1. (SELECTED) Domain concepts in parameters and bodies, protocol concerns in headers
2. Decide per concern where it travels
3. Carry protocol concerns in query parameters and response envelopes

### Option 1 (SELECTED): Domain concepts in parameters and bodies, protocol concerns in headers

Paths, query parameters and bodies stay what ADR012 and each slice's request and response models define. A concern about the protocol, such as a precondition on the log position, becomes a request or response header. A shared module declares it once, and every documented response includes it.

#### Consequences

- Adopted because: query parameters and body shapes keep describing the domain, so a client that ignores a protocol concern sees the same API as before.
- Adopted because: adding a protocol concern changes no existing body schema, so no response is wrapped in an envelope and generated clients keep their models.
- Adopted because: it follows HTTP's own split, where conditional requests such as `If-None-Match` travel in headers and leave the resource's address alone.
- Adopted despite: a header the route sends but the OpenAPI spec omits is invisible to every generated client, so each header has to be declared on every documented response, not just the 200.
- Adopted despite: headers are harder to see and to set from a browser or a simple client than query parameters and body fields.
- Adopted despite: the 201 body of a command (ADR011) still carries the append position, against the rule.

### Option 2: Decide per concern where it travels

There is no rule. Each new protocol concern picks a query parameter, a body field or a header when it arrives, as the kit had done so far.

#### Consequences

- Rejected because: two concerns can land in two different places, and a client has to learn each one's placement.
- Rejected despite: it costs nothing until a concern arrives, and each choice can fit its case.

### Option 3: Carry protocol concerns in query parameters and response envelopes

The precondition goes in the address (`GET /dogs/{dog_id}/profile?position_at_least=…`), and every view response is wrapped in an envelope that carries the current position next to the domain data.

#### Consequences

- Rejected because: a query parameter that does not select a different resource still changes the address, and it splits a shared cache's key.
- Rejected because: wrapping every view response in an envelope changes every existing body shape and every generated client model.
- Rejected despite: query parameters and body fields are easier to see and to set from a browser or a simple client than headers.

## Supporting Material

- *View positions* in the project guidance at e829586 https://github.com/Midnighter/build-kit-pyeventsourcing/blob/e829586a06daa291088c7b1bfbb584887c78e9a6/templates/root/CLAUDE.md
- The materialized-view reference at e829586 https://github.com/Midnighter/build-kit-pyeventsourcing/blob/e829586a06daa291088c7b1bfbb584887c78e9a6/templates/.claude/skills/build-state-view/references/materialized.md
- Commit e829586, add read-your-writes behavior https://github.com/Midnighter/build-kit-pyeventsourcing/commit/e829586a06daa291088c7b1bfbb584887c78e9a6
