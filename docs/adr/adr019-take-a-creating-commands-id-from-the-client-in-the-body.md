# ADR019 - Take a creating command's id from the client in the body

- Date: 2026-08-16
- Status: SUPERSEDED
- Superseded by [ADR025 - Mint a creating command's id in the backend and verify client ids](adr025-mint-a-creating-commands-id-in-the-backend-and-verify-client-ids.md), 2026-12-28: The backend mints a creating command's id, and ids a client sends are verified.
- Author: Moritz E. Beber

## Decision

A command that creates its entity is addressed as `POST /{entities}/{action}`, such as `POST /users/register`, and takes the new entity's id from the client as a body field. The id is not lifted to a path parameter, because an id for a thing that does not exist yet is not an address, and neither the route nor the slice generates it.

## Context

ADR012 addresses a command by its consistency boundary and the domain's own verb. A command on an existing entity nests under that entity, as in `POST /licences/{licence_id}/cancel`, and its id is a path parameter that must not also appear in the body. A creating command has no existing entity to nest under, so it sits under its collection, as in `POST /users/register`. The first version of the scheme allowed a creating command's id to be either generated or supplied by the client, and its worked example generated one, so the rule did not say which.

Three facts constrained the choice. The slice needs the id before it runs, because the id goes into the boundary tag (`user:{user_id}`) and into the decision. The command response carried only `event_ids` and `position`, so it had no field for an id the server minted. And no template had ever generated an entity id: the only id the kit minted was a replacement `correlation_id` in the metadata module.

## Options

1. (SELECTED) Client supplies the id in the body of `POST /{entities}/{action}`
2. The command generates the id

### Option 1 (SELECTED): Client supplies the id in the body

The request model carries the new entity's id as a field, the route passes the body to the slice unchanged, and the path has no id parameter: `POST /users/register` with the body `{user_id, ...}`.

#### Consequences

- Adopted because: the slice gets the id it needs for its boundary tag and its decision before it runs, with no extra step in the route.
- Adopted because: the command response needs no new field, since it held only `event_ids` and `position`.
- Adopted because: the path carries no id for something that does not exist yet, so every id in a path names an existing entity.
- Adopted despite: the client must generate unique ids, and nothing checks the id it sends.

### Option 2: The command generates the id

The route or the slice generates the new entity's id, for example with `uuid4()`, and the request body carries no id.

#### Consequences

- Rejected because: the command response had no field for the new id, so the client would get back event ids and a position but not the id it needs to address the entity afterwards.
- Rejected because: a retried request would create a second entity, whereas a retry with a client-supplied id hits the same boundary tag and the command's guard refuses it.
- Rejected despite: the server would control the id's format and uniqueness, and the client would not need to generate ids.

## Supporting Material

- The commit that first placed creating commands in the URL scheme and allowed either a generated or a client-supplied id: https://github.com/Midnighter/build-kit-pyeventsourcing/commit/3058af92e37b593934ef2e025688ad98ff413dec
- The commit that settled on the client-supplied id in the body: https://github.com/Midnighter/build-kit-pyeventsourcing/commit/884d9eb8260f37389c0f54ad5171bb721657805b
