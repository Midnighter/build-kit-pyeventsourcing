# On-Demand State View

Steps 3–7 for the **on-demand** approach: the projection is rebuilt from the
event store on every query. Read this only after Step 1 of `SKILL.md` selected
this approach.

The projection is expressed as an `eventsourcing.pydantic.QuerySlice` subclass.
Its `consistency_boundary()` selects the events to replay, and its `@event`
handlers fold them into attributes. It has no `execute()`: the library defines
none for queries, which record nothing. The route constructs the view and hands
it to **the project's one central application**, `{ProjectName}App` in
`src/snake_case({ProjectName})/shared/application.py`, which advances it and
returns it. A slice never defines an application of its own — see **Key
patterns**.

```text
Request
    │
    ▼
{ProjectName}App.do({SliceName}View(...))  # replays matching events into the view's attributes
    │
    ▼
Response model
```

---

## Step 3 — Create `projection.py`

File: `src/snake_case({ProjectName})/context/snake_case({Context})/slice/snake_case({SliceName})/projection.py`

Pick the consistency boundary tags first — see *Consistency boundary tags* in
`SKILL.md`. For a single-entity read model, `tags=[]` is almost never right.

```python
from uuid import UUID  # noqa: TC003

from eventsourcing import Selector, event
from eventsourcing.pydantic import QuerySlice

from snake_case({ProjectName}).context.snake_case({Context}).events import {EventName}


class {SliceName}View(QuerySlice):
    """DCB query slice that projects {SliceName} state for a single entity."""

    def __init__(self, entity_id: UUID) -> None:
        # Query arguments live on self, beside the state the handlers build.
        self._entity_id = entity_id
        self.found = False
        self.first_field = ""
        self.second_field = 0

    def _tags(self) -> list[str]:
        # Consistency boundary keyed by the entity this view reads.
        return [f"{{entity_kind}}:{self._entity_id}"]

    def consistency_boundary(self) -> list[Selector]:
        """Select the events this view replays."""
        # tags MUST be a subset of the tags used at `trigger_event` in the
        # emitting slice — see `_tags()`.
        return [Selector(types=[{EventName}], tags=self._tags())]

    @event({EventName})
    def _(self, first_field: str, second_field: int) -> None:
        # Project the event onto attributes read by the route.
        self.found = True
        self.first_field = first_field
        self.second_field = second_field
```

Notes on the template:

- **`projection.py` contains the query slice and nothing else.** Do not add a `DcbApplication` subclass here or anywhere in the slice package — the project has exactly one application (Step 4).
- **A query slice has no `execute()`.** `consistency_boundary()` and the `@event` handlers are the whole of it, and `trigger_event()` on one raises `ProgrammingError`.
- **Import at runtime every type a handler annotates**, such as `UUID`. The library reads the handler's signature, so an import under `TYPE_CHECKING` raises `NameError` at the first replayed event; silence `TC003` on that line instead.

### Read-model complexity guide

| Scenario | Projection attributes |
|----------|-----------------------|
| Single-entity presence check | `self.found = False` plus the fields to expose |
| Append-only list per entity (e.g. tricks per dog) | `self.items: list[str] = []` |
| Count / aggregate per entity | `self.count = 0` |
| Multi-entity collection view (rare) | `self.entries: dict[UUID, EntryState] = {}` — and re-scope tags |

For the common per-entity case, tag scoping does the heavy lifting: the replayed
events are already filtered to that entity, so a handful of plain attributes on
`self` are enough.

---

## Step 4 — Create `routes.py`

File: `src/snake_case({ProjectName})/context/snake_case({Context})/slice/snake_case({SliceName})/routes.py`

```python
from typing import Annotated
from uuid import UUID  # noqa: TC003

from fastapi import APIRouter, Depends, HTTPException, Path, Response, status

from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).projection import (
    {SliceName}View,
)
from snake_case({ProjectName}).shared import (
    NOT_FOUND_RESPONSE,
    VIEW_RESPONSES,
    ApiModel,
    PositionAtLeast,
    {ProjectName}App,
    get_application,
    is_behind,
    require_dog_owner_self,  # the slice's actor rule
    too_early,
    view_headers,
)

router = APIRouter(tags=["dogs"])  # the entity, pluralised — see SKILL.md step 5


class {SliceName}Response(ApiModel):
    """Response body for the {SliceName} query."""

    dog_id: UUID
    first_field: str
    second_field: int


# The router tag above, and the path and the id parameter below, are the *worked
# example* (`ViewDogProfile` over `tags=[f"dog:{dog_id}"]`), not placeholder
# tokens — substitute the entity and situation you settled on in `SKILL.md` →
# *Addressing the view*.
@router.get(
    "/dogs/{dogId}/profile",
    # Omit this line only if the board draws no actor for this slice —
    # see `SKILL.md` → *The actor rule*.
    dependencies=[Depends(require_dog_owner_self)],
    response_model={SliceName}Response,
    operation_id="snake_case({SliceName})",
    responses={**VIEW_RESPONSES, status.HTTP_404_NOT_FOUND: NOT_FOUND_RESPONSE},
)
async def snake_case({SliceName})(
    dog_id: Annotated[UUID, Path(alias="dogId")],
    response: Response,
    app: Annotated[{ProjectName}App, Depends(get_application)],
    position_at_least: PositionAtLeast = None,
) -> {SliceName}Response | Response:
    """{One-line description of the endpoint}."""
    view = app.do({SliceName}View(entity_id=dog_id))
    position = view.last_known_position
    if is_behind(position, position_at_least):
        return too_early(position)
    if not view.found:
        msg = f"{dog_id} not found"
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=msg,
            headers=view_headers(position),
        )
    response.headers.update(view_headers(position))
    return {SliceName}Response(
        dog_id=dog_id,
        first_field=view.first_field,
        second_field=view.second_field,
    )
```

Notes on the template:

- **A slice must never define its own application, nor its own dependency factory.** `get_application` is the single dependency; it reads the process-wide `{ProjectName}App` off `request.state` (Step 7 and `.build-kit/CLAUDE.md`).
- **`do()` takes a query slice and always returns it**, after advancing it over the events its `consistency_boundary()` selects, whether or not it has `@event` handlers. An instance runs once, so the route builds one per request. A view calls `app.do()` directly; `run_command()` is for commands.
- **`last_known_position` needs no code in `projection.py`.** It is inherited: it starts as `None`, and `repository.advance()`, called by `do()`, sets it to the replay's head position. It stays `None` on an empty store, and `view_headers()` then omits `X-Sequence-Position`.
- **The `is_behind` check here always passes, and it stays anyway.** `advance()` sets `last_known_position` to the *store head* rather than the boundary's last event, so an on-demand view is caught up by construction. Keeping the check means a client can poll any view the same way without knowing which kind it is — see `SKILL.md` → *The position contract*.
- **The 425 comes before the 404.** A caller polling for the entity it just created would otherwise be told the entity does not exist and stop.
- **All three responses carry the position.** The injected `response: Response` covers the 200 only — its headers are discarded when the handler raises or returns a `Response` of its own, which is why the 404 passes `headers=` to `HTTPException` and `too_early()` builds its own. `view_headers()` also emits `Cache-Control: no-store`; that is required, not tidiness (`.build-kit/CLAUDE.md` → *View positions*).
- **`response_model=` must stay explicit on the decorator.** The return annotation is a union with `Response`, which FastAPI cannot derive a schema from, so the success schema has to be declared — the same reason command routes declare it. The view class is a `QuerySlice`, not a `BaseModel`: map its attributes onto a Pydantic response model explicitly.
- **The router carries no `prefix`; the full path goes on the decorator.** One greppable path string per slice and no path parameter hidden in a prefix. The slice name lives on in `operation_id=`, which is what links the endpoint back to the slice in the generated spec; `tags=` groups the endpoint by entity instead, and is deliberately shared with other slices.
- **An id this backend minted is typed `UUID`**, on the path parameter, the view and the response model, so a malformed one answers 422 before the view runs. An id an external system chose, which a webhook records as it came, stays `str`.
- **The path parameter takes the entity's own name** as `slice.json` writes it (`dogId`), not a generic `entityId`; the handler argument stays `dog_id` through `Path(alias="dogId")`, and the `require_*` dependency declares the same alias. The internal `{SliceName}View(entity_id=…)` keyword is unaffected — that is the projection's own interface, not the public one.
- **The response body is camelCase on the wire.** `{SliceName}Response` subclasses `ApiModel`, so `dog_id` and `first_field` are sent as `dogId` and `firstField` (`.build-kit/CLAUDE.md` → *API names*).
- **Regenerate the spec once the route is wired in** (Step 7; `.build-kit/CLAUDE.md` → *The OpenAPI spec is the source of truth*), then stage `docs/openapi.json` with the rest of the slice.

The FastAPI/Pydantic house rules this template follows (`Annotated[…, Depends(…)]`, `EM101` message variables, runtime imports for Pydantic field types) are in `.build-kit/CLAUDE.md`. Status codes follow the *Error mapping* table in `SKILL.md`.

### Collection endpoints

If the view exposes a list (e.g. "all licences for an organisation"), keep the
same pattern but change the view's `_tags()` to the parent entity (`[]` for a
truly global list, justified in the docstring). Project into a collection on
`self`, such as a `dict` keyed by each entry's id. A handler receives only the
event's fields, never its tags, so that id has to be one of them. The route
returns `list[{SliceName}Response]`, and declares the same in `response_model=`.

**Drop the 404 entirely when you do.** A collection view has no absence case: an
empty collection at 200 is the complete, correct answer to "what is in here?",
and 404 would tell the caller its address was wrong when it was not. So the
`found` check and `HTTPException` come out, `responses=VIEW_RESPONSES` loses its
`NOT_FOUND_RESPONSE` entry, and the return annotation narrows to
`list[{SliceName}Response] | Response`. The precondition check stays exactly where
it is — it guards the whole response, not the lookup, so it has nothing to do
with whether a 404 exists.

The address follows the tags, as always: a list scoped to a parent entity nests
under it (`GET /organisations/{organisationId}/licences`), while a list with no
single parent goes to the root and takes query parameters
(`GET /available-stays?from=…&to=…`), each camelCase one declared with
`Query(alias=…)`.

---

## Step 5 — Acceptance tests (slice-level, GWT)

File: `tests/acceptance/snake_case({Context})/snake_case({SliceName})/test_snake_case({SliceName}).py`

Slice-level tests drive the view directly through
`eventsourcing.testing.slices.given(...).when(...).then()` and assert on the
returned view's attributes.

```python
from uuid import uuid4

from eventsourcing import Tagged
from eventsourcing.testing.slices import given

from snake_case({ProjectName}).context.snake_case({Context}).events import {EventName}
from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).projection import (
    {SliceName}View,
)

# The given events and the view share one id: an event outside the view's
# consistency boundary makes `when()` raise.
_ENTITY_ID = uuid4()
_TAGS = [f"{{entity_kind}}:{_ENTITY_ID}"]


def _view() -> {SliceName}View:
    return {SliceName}View(entity_id=_ENTITY_ID)


def test_snake_case({SliceName})_projects_snake_case({EventName})() -> None:
    """Happy path: replaying {EventName} populates the view's fields."""
    prior = Tagged(
        decision={EventName}(first_field="a", second_field=1),
        tags=_TAGS,
    )

    view = given(prior).when(_view()).then()

    assert view.found is True
    assert view.first_field == "a"
    assert view.second_field == 1


def test_snake_case({SliceName})_reports_not_found_when_no_events() -> None:
    """When no events have been emitted, the view reports the entity as absent."""
    view = given().when(_view()).then()

    assert view.found is False
```

### GWT API notes

- **End with `.then()`.** GWT is lazy: `when()` only checks the boundary, and `then()` runs the view and returns it. A test that stops at `when()` has replayed nothing, so an absence assertion passes whatever the view does.
- **`then()` takes no arguments for a view**, which records no events. Assert on the returned view's attributes.
- **An instance runs once**, so build a new one for each specification.
- **GWT leaves `last_known_position` at `None`.** Test the position in the integration suite.
- Cross-entity isolation can't be tested here (`.build-kit/CLAUDE.md` explains why GWT rejects out-of-boundary histories). Prove it in the **integration suite**.

---

## Step 6 — Integration tests (API-level, TestClient)

File: `tests/integration/snake_case({Context})/test_snake_case({SliceName}).py`

These prove the FastAPI route wires the projection correctly and returns the
right status codes and bodies. They belong in `tests/integration/` — a separate
test env from acceptance tests. **Send and assert camelCase keys**, as a client
would.

**Use the shared `client` and `dcb_app` fixtures from `tests/integration/conftest.py`** — do not
build a local `FastAPI()` and do not register any `dependency_overrides`. `client`
wraps the real `create_app()` in a `with TestClient(...)` block, so each
test runs the lifespan and gets its own freshly-constructed `{ProjectName}App` over its
own in-memory store. Testing the real app is also the second line of defence
against two slices claiming the same path — the first being the spec you grepped
in *Addressing the view*.

### Arranging the events the view reads

To exercise the happy path you need events in the store. **Seed them as raw
`Tagged` events** with `dcb_app.events.append([...])` — never by driving the
emitting state-change slice. `dcb_app` is the application the routes use, from
the shared fixture beside `client`.

```python
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from eventsourcing import Tagged

from snake_case({ProjectName}).context.snake_case({Context}).events import {EventName}
from snake_case({ProjectName}).shared import POSITION_AT_LEAST_HEADER, POSITION_HEADER

if TYPE_CHECKING:
    from fastapi.testclient import TestClient

    from snake_case({ProjectName}).shared import {ProjectName}App


@pytest.fixture
def entity_id() -> UUID:
    """Provide the id of the entity under test."""
    return uuid4()


@pytest.fixture
def path(entity_id: UUID) -> str:
    """Provide the view's address for that entity."""
    return f"/dogs/{entity_id}/profile"


@pytest.fixture
def prior_thing(dcb_app: {ProjectName}App, entity_id: UUID) -> {EventName}:
    """Seed the fact this view projects."""
    decision = {EventName}(first_field="a", second_field=1)
    tags = [f"{{entity_kind}}:{entity_id}"]
    dcb_app.events.append([Tagged(decision=decision, tags=tags)])
    return decision


def test_snake_case({SliceName})_missing_entity_returns_404(
    client: TestClient,
    path: str,
) -> None:
    """Over an empty store there is no entity, and no position to report."""
    response = client.get(path)

    assert response.status_code == 404
    assert POSITION_HEADER not in response.headers


def test_snake_case({SliceName})_returns_projected_state(
    client: TestClient,
    path: str,
    entity_id: UUID,
    prior_thing: {EventName},
) -> None:
    """The response carries the projected state under its camelCase names."""
    response = client.get(path)

    assert response.status_code == 200
    assert response.json() == {
        "dogId": str(entity_id),
        "firstField": prior_thing.first_field,
        "secondField": prior_thing.second_field,
    }


@pytest.mark.usefixtures("prior_thing")
def test_snake_case({SliceName})_does_not_show_another_entity(
    client: TestClient,
    dcb_app: {ProjectName}App,
) -> None:
    """Another entity's events stay out, and the 404 reports the position."""
    response = client.get(f"/dogs/{uuid4()}/profile")

    assert response.status_code == 404
    assert response.headers[POSITION_HEADER] == str(dcb_app.recorder.head())


def test_snake_case({SliceName})_malformed_id_answers_422(client: TestClient) -> None:
    """The id is a UUID."""
    response = client.get("/dogs/not-a-uuid/profile")

    assert response.status_code == 422
```

The URL, the fields and the id are the worked example again — use what you chose in *Addressing the view*.

The rules:

- **Each seeded fact is its own `@pytest.fixture`, declared in the test's signature** — never a helper called from the test body. Fixtures compose (a richer history depends on a simpler one), so a test names only the deepest fact it needs. This also makes ordering structural: pytest resolves the graph before the body runs, so seeding cannot accidentally happen after the request under test.
- **Ids get fixtures too**, so the arrangement and the URL share one value. Slice-specific ids and histories live in the slice's own test module; the shared `conftest.py` holds only what every slice uses.
- **Return the seeded `Decision`** so the test can assert the response against exactly what it arranged.
- **Raw events, not another slice.** A test for this view should not have to satisfy the emitting slice's validation rules, nor break when they change — and raw events let a test construct histories a slice would legitimately refuse to produce.
- **Pass the events alone** — supplying `cb`/`after` re-introduces an append condition. Omitting both is the unconditional write a seed wants.
- **Tags must satisfy Selector tags ⊆ trigger tags.** Seeding under the wrong tag is silently invisible rather than an error.

### The position contract needs tests of its own

The route reports where it is and honours a caller's precondition (`SKILL.md` → *The
position contract*). All of it is invisible when broken — a route that forgets the
header still answers a perfectly good 200 — so pin it, in the same module:

```python
@pytest.mark.usefixtures("prior_thing")
def test_snake_case({SliceName})_reports_its_position(
    client: TestClient,
    dcb_app: {ProjectName}App,
    path: str,
) -> None:
    """A successful query reports the position the view reflects."""
    response = client.get(path)

    assert response.status_code == 200
    assert response.headers[POSITION_HEADER] == str(dcb_app.recorder.head())


@pytest.mark.usefixtures("prior_thing")
def test_snake_case({SliceName})_reports_too_early_when_behind(
    client: TestClient,
    dcb_app: {ProjectName}App,
    path: str,
) -> None:
    """A precondition the view cannot meet is answered with 425, not with stale data."""
    response = client.get(path, headers={POSITION_AT_LEAST_HEADER: "1000000"})

    assert response.status_code == 425
    assert response.content == b""
    assert response.headers[POSITION_HEADER] == str(dcb_app.recorder.head())


def test_snake_case({SliceName})_checks_the_precondition_before_the_404(
    client: TestClient,
    path: str,
) -> None:
    """A caller waiting for an entity is told to come back, not that it is absent."""
    response = client.get(path, headers={POSITION_AT_LEAST_HEADER: "1000000"})

    assert response.status_code == 425
```

- **`POSITION_HEADER` is `X-Sequence-Position`, and `POSITION_AT_LEAST_HEADER` is `X-Sequence-Position-AtLeast`.**
- **The 425 tests are deterministic because the position is unreachable**, not because they
  raced the store into a lag window. An on-demand view is caught up by construction, so
  there is no real lag to catch — any position the store could actually reach would pass
  the check and return 200.
- **Seed at least one event before asserting the header.** Against an empty store
  `last_known_position` is `None` and the header is absent.
- **Compare with the store's head, never a literal.** The position counts every event the
  fixtures seeded, not only the ones this view projects.

A **collection** view has no 404. The tests above that expect one expect 200 with an
empty list instead.

### A guarded view needs two more tests

A **401** with no `Authorization` header, and a **403** as the wrong actor — with the data
seeded, so the test proves the rule refused the read rather than that there was nothing to
return. Assert `response.json()["detail"]` as well as the status. For an owner-scoped view,
add a third: the *other* subject reading their **own** account gets 200 and sees none of
this one's data. That is what distinguishes "the view is scoped by id" from "the rule
happens to refuse cross-account reads" — two different things, and only the first survives
a change to the rule.

Take headers from the auth fixtures in `tests/integration/conftest.py`; the `client`
fixture stays anonymous so each test names the actor it speaks for.

---

## Step 7 — Wire the router into the central FastAPI app

**Mandatory for every slice.** In `src/snake_case({ProjectName})/main.py`, add the import and the
`include_router` line inside `create_app()`:

```python
from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).routes import (
    router as snake_case({SliceName})_router,
)

def create_app() -> FastAPI:
    ...
    app.include_router(snake_case({SliceName})_router)
```

Those two lines are the only per-slice change to `main.py`. An on-demand view has
no processor, so neither the `lifespan` nor `worker.py` is touched, and
`src/snake_case({ProjectName})/shared/application.py` is never edited at all.

**Append the line to the end of the block, ahead of the health router if there is
one, which stays last; do not reorder the existing ones.**
Starlette serves the first route whose pattern fully matches, so a path parameter
registered ahead of a literal it can match silently swallows that literal's requests
and answers them from the wrong handler — no startup error, no log line. Appending
keeps every already-working route ahead of yours. If this view's path *could* be
matched by an existing parameterised path, redesign the address rather than relying
on the order (`.build-kit/CLAUDE.md` → *Never let a literal segment sit where a path
parameter could match it*).

Once the router is included the route exists on the real app, so **regenerate the
spec and stage it with the slice** — the project's regeneration command is in
`.build-kit/CLAUDE.md` → *The OpenAPI spec is the source of truth*, and it
rewrites `docs/openapi.json` in place.

Confirm the diff adds exactly the path you intended and changes nothing else — a
diff that *moves* an existing endpoint means this slice took a path another one
was already using.

One benign exception: adding the **first** parameter to a previously
parameter-less operation makes FastAPI emit a `422` response for it that was
not there before. A view route picks up its first parameter from
`X-Sequence-Position-AtLeast` alone, so a collection view with no path or query
parameters gains a 422 the moment it adopts the position contract. That is
generated, correct, and not a collision — do not try to suppress it.

---

## Key patterns

- **Projection state lives on `self`.** `__init__` sets defaults; `@event` handlers mutate them; the route reads them after `do()` and maps them to a response model.
- **Tags scope the boundary; attributes answer the query.** `Selector.tags` narrows the replay to the affected entity; the fields on `self` then reflect that entity's projected state. Never rely on state alone with `tags=[]` unless the read model is genuinely system-wide.
- **One application for the whole process.** Slices never subclass `DcbApplication`. Each `DcbApplication()` instance gets its *own* in-memory store, so a per-slice application would replay an event store no writer ever writes to — the view would always report the entity absent.
- **The application's lifetime belongs to the FastAPI lifespan.** `DcbApplication` is a context manager; hold it with `with`, never `lru_cache`, which has no teardown hook and so would skip `close()` (and, under Postgres, the connection-pool teardown).
- **This slice type adds no telemetry code — it is already covered.** The project is instrumented (Step 0), and an on-demand view has no background thread and no consumer side: the request's HTTP span from `instrument_app` covers it end to end, `do()`'s own span labels the replay, and the reads it performs show up as event-store spans. So do not import OpenTelemetry into `projection.py` or `routes.py`, and do not open a span around the replay — a `consumer_span` is the materialized approach's concern, not this one. Nothing missing here; nothing to add.

---

## Files to create

```
docs/
    openapi.json                                          # REGENERATED, not hand-written
src/snake_case({ProjectName})/
    main.py                                               # EDITED, not created — one import + one include_router line
src/snake_case({ProjectName})/shared/
    __init__.py                                           # SHARED RUNTIME — the only import path for slices
    api.py                                                # SHARED RUNTIME — verified in Step 0; ApiModel, the base of the response model
    metadata.py                                           # SHARED RUNTIME — verified in Step 0; this slice type adds nothing to it
    telemetry.py                                          # SHARED RUNTIME — verified in Step 0; this slice type adds nothing to it
    application.py                                        # SHARED RUNTIME — verified in Step 0; NOT edited by a slice
    view.py                                               # SHARED RUNTIME — verified in Step 0; the position helpers routes.py imports
src/snake_case({ProjectName})/context/snake_case({Context})/
    events.py                                             # shared event Decisions (add new types here; do not remove existing ones)
src/snake_case({ProjectName})/context/snake_case({Context})/slice/
    __init__.py                                           # created by the context's first slice: header + one-line docstring
src/snake_case({ProjectName})/context/snake_case({Context})/slice/snake_case({SliceName})/
    __init__.py                                           # package marker
    projection.py                                         # query slice ONLY — no application class
    routes.py                                             # FastAPI router with GET endpoint
tests/acceptance/snake_case({Context})/snake_case({SliceName})/
    test_snake_case({SliceName}).py                       # slice-level GWT tests (eventsourcing.testing.slices)
tests/integration/snake_case({Context})/
    test_snake_case({SliceName}).py                       # API-level tests (fastapi.testclient.TestClient)
```
