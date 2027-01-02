# Creating Command

Read this when the command **creates its own entity**, alongside `SKILL.md`. Each section
below replaces or extends the part of the same step in `SKILL.md`. Everything else there
still applies, the notes on its templates included.

---

## Step 3 — `slice.py`

The route mints the new id and passes it in, so there is nothing to verify. The request carries no id, and a retry arrives with a *new* one: the handler takes the original id from the earlier event, and `execute()` compares every field but the id. The worked example is `IssueLicence`.

```python
from uuid import UUID  # noqa: TC003

from eventsourcing import Selector, event

from snake_case({ProjectName}).context.snake_case({Context}).events import {EventName}
from snake_case({ProjectName}).shared import IdempotencyKeyReused, IdempotentSlice


class {SliceName}Slice(IdempotentSlice):
    """
    Issue a licence to a holder.

    The licence id is new, so there is none to verify.
    """

    def __init__(self, licence_id: UUID, holder: str, idempotency_key: UUID) -> None:
        super().__init__(idempotency_key)
        self.licence_id = licence_id
        self.holder = holder
        self.earlier: str | None = None

    def consistency_boundary(self) -> list[Selector]:
        """Select the new licence and whatever this key recorded."""
        return [
            Selector(types=[{EventName}], tags=[f"licence:{self.licence_id}"]),
            *self.key_selectors(),
        ]

    @event({EventName})
    def _(self, licence_id: UUID, holder: str) -> None:
        if self.recorded_under_key():
            self.licence_id = licence_id
            self.earlier = holder

    def execute(self) -> None:
        """Replay a retry, and otherwise issue the licence."""
        if self.earlier is not None:
            if self.earlier != self.holder:
                raise IdempotencyKeyReused
            self.replay()
            return
        self.trigger_event(
            {EventName},
            [f"licence:{self.licence_id}", *self.key_tags()],
            licence_id=self.licence_id,
            holder=self.holder,
        )
```

A rule over something other than the new entity, such as one licence per holder, adds its own selector and tag.

---

## Step 4 — `routes.py`

### The address

**Commands that create their own entity** have no id to nest under, but still sit under the collection: `POST /users/register`. **The backend mints the id**: the request has no id field, even where `slice.json` lists one among the command's fields, and the 201 body returns it.

```
RegisterUser (creates the entity)
    -> POST /users/register        201 body: {userId}
```

For a command that creates its own entity the tag is the entity being created: `POST /users/register` is tagged `users`.

### A creating command's route

The route mints the id, the request model has no id field, and the body of the 201 holds the id and nothing else. It reads the id from the slice **after** `run_command()`, so a retry answers with the original one.

```python
from typing import Annotated
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, Response, status

from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).slice import (
    {SliceName}Slice,
)
from snake_case({ProjectName}).shared import (
    COMMAND_RESPONSES,
    ApiModel,
    IdempotencyKey,
    {ProjectName}App,
    command_response,
    get_application,
    run_command,
)

router = APIRouter(tags=["licences"])


class {SliceName}Request(ApiModel):
    """Request body for the {SliceName} command."""

    holder: str


class {SliceName}Response(ApiModel):
    """The new licence's id."""

    licence_id: UUID


@router.post(
    "/licences/issue",
    status_code=status.HTTP_201_CREATED,
    response_model={SliceName}Response,
    responses=COMMAND_RESPONSES,
    operation_id="snake_case({SliceName})",
)
async def snake_case({SliceName})(
    body: {SliceName}Request,
    key: IdempotencyKey,
    app: Annotated[{ProjectName}App, Depends(get_application)],
) -> Response:
    """{One-line description of the endpoint}."""
    recorded, slice_ = run_command(
        app,
        lambda: {SliceName}Slice(
            licence_id=uuid4(),
            idempotency_key=key,
            **body.model_dump(),
        ),
    )
    return command_response(
        recorded,
        slice_,
        {SliceName}Response(licence_id=slice_.licence_id),
    )
```

---

## Step 5 — Acceptance tests

For a creating command, the replay test shows that a retry takes the original id. Its history is the earlier event under another id, as a request mints a new one:

```python
def test_snake_case({SliceName})_replay_takes_the_original_id() -> None:
    """The retry mints an id of its own, and answers with the first."""
    original, key = uuid4(), uuid4()
    tag = f"idempotency:{key}"
    prior = Tagged(
        decision={EventName}(licence_id=original, holder="Ada"),
        tags=[f"licence:{original}", tag],
        metadata={IDEMPOTENCY_TAG_KEY: tag},
    )

    slice_ = given(prior).when({SliceName}Slice(uuid4(), "Ada", key)).then()

    assert slice_.licence_id == original
```

---

## Step 6 — Integration tests

These tests use the imports and `_key()` of the module in `SKILL.md` Step 6.

A **creating** route's response holds only the minted id, and the same test finds that id on the recorded event:

```python
def test_snake_case({SliceName})_answers_the_minted_id(
    client: TestClient,
    dcb_app: {ProjectName}App,
) -> None:
    """The body is the id alone, and the event carries it."""
    response = client.post("/licences/issue", json={"holder": "Ada"}, headers=_key())

    assert response.status_code == 201
    assert int(response.headers[POSITION_HEADER]) > 0
    (recorded,) = dcb_app.events.read()
    assert response.json() == {"licenceId": str(recorded.decision.licence_id)}
    assert f"licence:{recorded.decision.licence_id}" in recorded.tags
```

Its replay test asserts that both responses have the same body, and that one event was recorded.
