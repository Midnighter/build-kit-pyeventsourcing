# Webhook

Read this when the slice is a **webhook ingress**, alongside `SKILL.md`. Each section
below replaces or extends the part of the same step in `SKILL.md`. Everything else there
still applies, the notes on its templates included.

---

## Step 3 — `slice.py`

A webhook records what an external system has already done (`SKILL.md` Step 4 says when a slice is one). It refuses nothing, keeps the sender's ids as the strings they sent and verifies none. Often its boundary is the key alone. The worked example is the external event `Dog Registered`.

```python
from uuid import UUID  # noqa: TC003

from eventsourcing import Selector, event

from snake_case({ProjectName}).context.snake_case({Context}).events import {EventName}
from snake_case({ProjectName}).shared import IdempotencyKeyReused, IdempotentSlice


class {SliceName}Slice(IdempotentSlice):
    """
    Record that an external system registered a dog.

    The dog id is the sender's, so nothing here can verify it.
    """

    def __init__(self, dog_id: str, name: str, idempotency_key: UUID) -> None:
        super().__init__(idempotency_key)
        self.dog_id = dog_id
        self.name = name
        self.earlier: tuple[str, str] | None = None

    def consistency_boundary(self) -> list[Selector]:
        """Select whatever this delivery recorded."""
        return self.key_selectors()

    @event({EventName})
    def _(self, dog_id: str, name: str) -> None:
        if self.recorded_under_key():
            self.earlier = (dog_id, name)

    def execute(self) -> None:
        """Replay a redelivery, and otherwise record the event."""
        if self.earlier is not None:
            if self.earlier != (self.dog_id, self.name):
                raise IdempotencyKeyReused
            self.replay()
            return
        self.trigger_event(
            {EventName},
            [f"dog:{self.dog_id}", *self.key_tags()],
            dog_id=self.dog_id,
            name=self.name,
        )
```

---

## Step 4 — `routes.py`

### The address

```
external "Dog Registered" -> automation -> the domain's own command
    -> POST /webhooks/dog-registered    tags=["webhooks"]    202 Accepted
```

- **Path** — `POST /webhooks/{external-event}`, the external event's name as a **past participle**, kebab-case. Not an imperative: `register` claims the caller is instructing us and that we may decline, when the sender already decided and our only honest answers are "recorded" and "retry me".
- **Tag** — `webhooks`, the one case that is not tagged by entity. `/webhooks/` marks an operational boundary: paths an external retry loop hammers, that need at-least-once tolerance, and that no first-party client should call.
- **Status** — `202 Accepted`, not 201. See the template notes below.
- **Ids** — the external system's ids stay in the body, as the sender gave them.
- **Key** — derived from the sender's delivery id, so the sender sends no `Idempotency-Key`.
- **Request model** — name it for the payload it carries (`DogRegisteredWebhook`), not for a command (`RegisterDogRequest`).

### A webhook's route

No `IdempotencyKey`: `webhook_key()` derives the key from the sender's delivery id, named by the header you pass it, and the route's path. A missing id, or one over 255 characters, answers 400. Nothing is echoed, and there is no response body.

```python
from typing import Annotated
from uuid import UUID  # noqa: TC003

from fastapi import APIRouter, Depends, Response, status

from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).slice import (
    {SliceName}Slice,
)
from snake_case({ProjectName}).shared import (
    WEBHOOK_RESPONSES,
    ApiModel,
    {ProjectName}App,
    command_response,
    get_application,
    run_command,
    webhook_key,
)

router = APIRouter(tags=["webhooks"])


class DogRegisteredWebhook(ApiModel):
    """What the sender reports about a dog it registered."""

    dog_id: str  # The sender's id, kept as it came.
    name: str


@router.post(
    "/webhooks/dog-registered",
    status_code=status.HTTP_202_ACCEPTED,
    response_class=Response,
    responses=WEBHOOK_RESPONSES,
    operation_id="snake_case({SliceName})",
)
async def snake_case({SliceName})(
    body: DogRegisteredWebhook,
    key: Annotated[UUID, Depends(webhook_key("webhook-id"))],
    app: Annotated[{ProjectName}App, Depends(get_application)],
) -> Response:
    """{One-line description of the endpoint}."""
    recorded, slice_ = run_command(
        app,
        lambda: {SliceName}Slice(idempotency_key=key, **body.model_dump()),
    )
    return command_response(recorded, slice_, status_code=status.HTTP_202_ACCEPTED)
```

Notes on the template:

- **A webhook answers `HTTP_202_ACCEPTED` instead — the one exception, and it is about who did the work.** The route records the *external* event; the domain's own command is issued afterwards by the automation that follows it. It declares `WEBHOOK_RESPONSES` and passes 202 to `command_response()` as well as to the decorator. Do not generalise this: an ordinary command's work *is* done when it answers.

---

## Step 6 — Integration tests

These tests use the imports of the module in `SKILL.md` Step 6.

A **webhook** is tested for its 202, and for a redelivery that replays:

```python
def test_snake_case({SliceName})_redelivery_replays(
    client: TestClient,
    dcb_app: {ProjectName}App,
) -> None:
    """One delivery id records once, and is accepted both times."""
    delivery = {"webhook-id": "msg_1"}
    body = {"dogId": "dog-42", "name": "Rex"}

    first = client.post("/webhooks/dog-registered", json=body, headers=delivery)
    again = client.post("/webhooks/dog-registered", json=body, headers=delivery)

    assert (first.status_code, again.status_code) == (202, 202)
    assert again.headers[POSITION_HEADER] == first.headers[POSITION_HEADER]
    assert len(list(dcb_app.events.read())) == 1


@pytest.mark.parametrize("delivery", [{}, {"webhook-id": "x" * 256}])
def test_snake_case({SliceName})_needs_a_delivery_id(
    client: TestClient,
    delivery: dict[str, str],
) -> None:
    """Missing or over-long answers 400."""
    body = {"dogId": "dog-42", "name": "Rex"}

    response = client.post("/webhooks/dog-registered", json=body, headers=delivery)

    assert response.status_code == 400
    assert response.json()["type"] == "delivery_id_invalid"
```
