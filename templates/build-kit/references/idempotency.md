# Idempotency key reference implementation

The working source for `src/snake_case({ProjectName})/shared/idempotency.py`, its wiring, and its
tests. Copy from here rather than deriving it from prose — the rules a slice follows live
in `.build-kit/CLAUDE.md` → *Idempotency* and are deliberately not repeated below.

Read this when:

- **First-time project setup** creates the shared runtime (`.build-kit/CLAUDE.md` →
  *First-time project setup*), or
- a build skill's **Step 0** finds `idempotency.py` missing in an existing project.

`idempotency.py` is shared runtime, written **once** per project. If it already exists,
import its names from `snake_case({ProjectName}).shared` and change nothing.

### Placeholders

Every placeholder used below, so you do not have to open a build skill to resolve one.
All are **PascalCase**; the `snake_case(...)` form is derived from them at
code-generation time, never carried separately.

| Placeholder | Derived from | Example |
|---|---|---|
| `{ProjectName}` | `[project] name` in `pyproject.toml`, PascalCase | `MyProject` |
| `snake_case({ProjectName})` | the single top-level package under `src/` — **confirm it on disk** rather than deriving a name that is not there | `my_project` |
| `{ProjectAuthor}` | `name` from `[project] authors` — copy the exact spelling already used by existing modules | `A. N. Author` |
| `{YYYY}` | the current year, matching the headers on existing modules | `2026` |

The Example column is a worked illustration only — every value comes from the project you
are in, never from this table.

Every file below still needs the copyright header and docstrings the pre-commit hooks
enforce — they are present in these templates, unlike the abbreviated ones in the build
skills.

---

## 1. `src/snake_case({ProjectName})/shared/idempotency.py`

```python
# Copyright {YYYY} {ProjectAuthor}
"""Make commands and webhooks safe to retry with idempotency keys."""

import re
from typing import TYPE_CHECKING, Annotated, Any, ClassVar, override
from uuid import NAMESPACE_URL, UUID, uuid5

from eventsourcing import Selector, get_metadata, set_metadata
from eventsourcing.pydantic import CommandSlice
from fastapi import Depends, FastAPI, Header, Request, status
from fastapi.responses import JSONResponse, PlainTextResponse
from pydantic.json_schema import SkipJsonSchema  # noqa: TC002
from starlette.datastructures import Headers, MutableHeaders

from snake_case({ProjectName}).shared.api import ApiModel
from snake_case({ProjectName}).shared.metadata import PRINCIPAL_ID_KEY

if TYPE_CHECKING:
    from collections.abc import Callable, Coroutine, Sequence

    from eventsourcing.pydantic import Decision
    from starlette.types import ASGIApp, Message, Receive, Scope, Send

IDEMPOTENCY_KEY_HEADER = "Idempotency-Key"
# The metadata key that tells a slice which key recorded an event.
IDEMPOTENCY_TAG_KEY = "idempotency_tag"
IDEMPOTENCY_DOCS_URL = "/docs"
MAX_DELIVERY_ID_LENGTH = 255

# A version 4 or 7 UUID of the RFC 9562 variant, quoted as a Structured Field
# String or bare. Such a key holds no personal data and cannot forge a tag.
_KEY_PATTERN = re.compile(
    r'("?)([0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\1',
    re.IGNORECASE,
)
# Marks a header that the spec shows as required, while a request without it
# still reaches the dependency, which answers 400 rather than FastAPI's 422.
_REQUIRED = "x-required"


class Problem(ApiModel):
    """The body of a problem+json response."""

    type: str
    title: str
    status: int
    detail: str
    instance: str


class IdempotencyError(Exception):
    """A request refused over its idempotency key or delivery id."""

    status_code: ClassVar[int] = status.HTTP_400_BAD_REQUEST
    problem_type: ClassVar[str]
    title: ClassVar[str]
    detail: ClassVar[str]


class MissingIdempotencyKeyError(IdempotencyError):
    """A command arrived without an idempotency key."""

    problem_type = "idempotency_key_missing"
    title = "Idempotency-Key is missing"
    detail = "Send an Idempotency-Key header holding a version 4 or 7 UUID."


class MalformedIdempotencyKeyError(IdempotencyError):
    """A command's idempotency key is not a version 4 or 7 UUID."""

    problem_type = "idempotency_key_malformed"
    title = "Idempotency-Key is malformed"
    detail = "Send an Idempotency-Key header holding a version 4 or 7 UUID."


class DeliveryIdError(IdempotencyError):
    """A webhook's delivery id is missing or too long."""

    problem_type = "delivery_id_invalid"
    title = "Delivery id is missing or too long"
    detail = f"Send a delivery id of 1 to {MAX_DELIVERY_ID_LENGTH} characters."


class IdempotencyKeyReused(IdempotencyError):  # noqa: N818
    """A key that recorded one request arrived with a different payload."""

    status_code = status.HTTP_422_UNPROCESSABLE_CONTENT
    problem_type = "idempotency_key_reused"
    title = "Idempotency-Key is already used"
    detail = "This key recorded a different request. Send a new key for a new one."


def parse_idempotency_key(value: str) -> UUID | None:
    """Return the key that a header value holds, or None when it holds none."""
    match = _KEY_PATTERN.fullmatch(value)
    return UUID(match[2]) if match else None


async def idempotency_key(
    header: Annotated[
        str | SkipJsonSchema[None],
        Header(
            alias=IDEMPOTENCY_KEY_HEADER,
            description=(
                "A version 4 or 7 UUID (RFC 9562), new for each request. Send "
                "the same key to retry one: the retry records nothing and "
                "answers like the original."
            ),
            json_schema_extra={_REQUIRED: True},
        ),
    ] = None,
) -> UUID:
    """Require a command's idempotency key."""
    if header is None:
        raise MissingIdempotencyKeyError
    if (key := parse_idempotency_key(header)) is None:
        raise MalformedIdempotencyKeyError
    return key


IdempotencyKey = Annotated[UUID, Depends(idempotency_key)]


def webhook_key(header: str) -> Callable[..., Coroutine[Any, Any, UUID]]:
    """Return the dependency that derives a webhook's key from `header`."""

    async def derive_key(
        request: Request,
        delivery_id: Annotated[
            str | SkipJsonSchema[None],
            Header(
                alias=header,
                description="The sender's id of this delivery, repeated on a retry.",
                json_schema_extra={_REQUIRED: True},
            ),
        ] = None,
    ) -> UUID:
        request.state.idempotency_key = None  # A webhook echoes no key.
        if not delivery_id or len(delivery_id) > MAX_DELIVERY_ID_LENGTH:
            raise DeliveryIdError
        # The path namespaces the id, which is hashed and so never stored.
        return uuid5(uuid5(NAMESPACE_URL, request.scope["route"].path), delivery_id)

    return derive_key


class IdempotentSlice(CommandSlice):
    """A command slice that records under an idempotency key and replays it."""

    def __init__(self, idempotency_key: UUID) -> None:
        # Read the caller here: inside an `@event` handler, the metadata in
        # context is that of the event being applied.
        principal_id = get_metadata().get(PRINCIPAL_ID_KEY)
        scope = "" if principal_id is None else f"{principal_id}:"
        self._key_tag = f"idempotency:{scope}{idempotency_key}"
        self.replay_position: int | None = None

    def key_tags(self) -> list[str]:
        """Return the tag that every event of this command carries."""
        return [self._key_tag]

    def key_selectors(self) -> list[Selector]:
        """Return the part of the consistency boundary that holds the key."""
        return [Selector(tags=self.key_tags())]

    def recorded_under_key(self) -> bool:
        """Say, in an `@event` handler, whether this key recorded the event."""
        return get_metadata().get(IDEMPOTENCY_TAG_KEY) == self._key_tag

    def replay(self) -> None:
        """Keep the position to answer with; call this and record nothing."""
        # `save()` overwrites `last_known_position` with 0 when nothing is new.
        self.replay_position = self.last_known_position

    @override
    def trigger_event[**P](
        self,
        decision_cls: Callable[P, Decision],
        tags: Sequence[str] = (),
        /,
        *args: P.args,
        **kwargs: P.kwargs,
    ) -> None:
        """Record an event, noting in its metadata which key recorded it."""
        with set_metadata({IDEMPOTENCY_TAG_KEY: self._key_tag}):
            super().trigger_event(decision_cls, tags, *args, **kwargs)


class IdempotencyMiddleware:
    """
    Echo a POST request's idempotency key on whatever response it gets.

    Args:
        app: The ASGI application this middleware wraps.

    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Add the normalised key to the response headers, errors included."""
        if scope["type"] != "http" or scope["method"] != "POST":
            await self.app(scope, receive, send)
            return

        header = Headers(scope=scope).get(IDEMPOTENCY_KEY_HEADER, "")
        state = scope.setdefault("state", {})
        state["idempotency_key"] = parse_idempotency_key(header)
        started = False

        async def send_with_key(message: Message) -> None:
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
                if key := state["idempotency_key"]:
                    MutableHeaders(scope=message)[IDEMPOTENCY_KEY_HEADER] = str(key)
            await send(message)

        try:
            await self.app(scope, receive, send_with_key)
        except Exception:
            # Starlette answers an unhandled error outside every middleware, so
            # answer it here to keep the key on it, and let the error carry on.
            if not started and state["idempotency_key"]:
                response = PlainTextResponse("Internal Server Error", 500)
                await response(scope, receive, send_with_key)
            raise


async def _answer_problem(request: Request, exc: Exception) -> JSONResponse:
    """Answer an `IdempotencyError` as problem+json linking the documentation."""
    assert isinstance(exc, IdempotencyError)  # noqa: S101
    problem = Problem(
        type=exc.problem_type,
        title=exc.title,
        status=exc.status_code,
        detail=exc.detail,
        instance=request.url.path,
    )
    link = f'<{IDEMPOTENCY_DOCS_URL}>; rel="describedby"; type="text/html"'
    return JSONResponse(
        problem.model_dump(),
        status_code=exc.status_code,
        headers={"Link": link},
        media_type="application/problem+json",
    )


def _declare_headers(spec: dict[str, Any]) -> None:
    """Mark the key headers required, and declare the echo on every response."""
    echo = {
        "description": "The idempotency key the server applied, in lowercase.",
        "schema": {"type": "string", "format": "uuid"},
    }
    for path in spec["paths"].values():
        for operation in path.values():
            for parameter in operation.get("parameters", []):
                if not parameter["schema"].pop(_REQUIRED, False):
                    continue
                parameter["required"] = True
                if parameter["name"] == IDEMPOTENCY_KEY_HEADER:
                    for response in operation["responses"].values():
                        headers = response.setdefault("headers", {})
                        headers[IDEMPOTENCY_KEY_HEADER] = echo


def install_idempotency(app: FastAPI) -> None:
    """Wire the echo, the problem responses and the spec into the application."""
    app.add_middleware(IdempotencyMiddleware)
    app.add_exception_handler(IdempotencyError, _answer_problem)
    build_spec = app.openapi

    def openapi() -> dict[str, Any]:
        spec = build_spec()
        _declare_headers(spec)
        return spec

    app.openapi = openapi
```

---

## 2. Wiring — written once

`command.py` declares and answers commands with this module's names
(`.build-kit/CLAUDE.md` → *First-time project setup*), and `shared/__init__.py` re-exports
its public names. In `main.py`, one call registers the echo middleware and the problem
handler and completes the OpenAPI spec. None of this is a per-slice edit.

### `src/snake_case({ProjectName})/main.py`

```python
from snake_case({ProjectName}).shared import install_idempotency


def create_app() -> FastAPI:
    configure_telemetry()
    app = FastAPI(lifespan=lifespan)
    instrument_app(app)
    install_idempotency(app)
    app.add_middleware(MetadataMiddleware)
    ...                                       # the existing `include_router` lines
    return app
```

---

## 3. `tests/unit/test_idempotency.py`

Which header values are keys, and how a slice records, replays and refuses. The slices are
built for the purpose, so the tests pass before the project has a command of its own.

```python
# Copyright {YYYY} {ProjectAuthor}
"""Unit tests for idempotency keys and the slices that record under them."""

from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from eventsourcing import IntegrityError, Selector, event, set_metadata
from eventsourcing.pydantic import Decision

from snake_case({ProjectName}).shared import (
    PRINCIPAL_ID_KEY,
    IdempotencyKeyReused,
    IdempotentSlice,
    {ProjectName}App,
    parse_idempotency_key,
)

if TYPE_CHECKING:
    from collections.abc import Iterator

_V4 = "8e03978e-40d5-43e8-bc93-6894a57f9324"
_V7 = "01977f2a-7c3e-7d4a-9f21-5b6c7d8e9f01"


@pytest.mark.parametrize(
    ("value", "key"),
    [
        (_V4, _V4),
        (f'"{_V4}"', _V4),
        (_V4.upper(), _V4),
        (_V7, _V7),
    ],
)
def test_parse_idempotency_key(value: str, key: str) -> None:
    """A version 4 or 7 UUID, quoted or bare, in either case."""
    assert parse_idempotency_key(value) == UUID(key)


@pytest.mark.parametrize(
    "value",
    [
        "",
        "order-42",
        f'"{_V4}',
        f'{_V4}"',
        _V4.replace("-", ""),
        f"urn:uuid:{_V4}",
        f"{_V4}\n",
        "8e03978e-40d5-13e8-bc93-6894a57f9324",  # Version 1 holds a MAC address.
        "8e03978e-40d5-53e8-bc93-6894a57f9324",  # Version 5 hashes any text.
        "8e03978e-40d5-43e8-cc93-6894a57f9324",  # Another variant.
    ],
)
def test_parse_idempotency_key_refuses(value: str) -> None:
    """Anything else is no key."""
    assert parse_idempotency_key(value) is None


class _Opened(Decision):
    """A box was opened, only these tests record it."""

    box_id: UUID
    label: str


class _Filled(Decision):
    """A box was filled, only these tests record it."""

    box_id: UUID
    item: str


class _Open(IdempotentSlice):
    """A creating command: every request mints a new id."""

    def __init__(self, box_id: UUID, label: str, idempotency_key: UUID) -> None:
        super().__init__(idempotency_key)
        self.box_id = box_id
        self.label = label
        self.earlier: str | None = None

    def consistency_boundary(self) -> list[Selector]:
        """Select the new box and whatever this key recorded."""
        return [
            Selector(types=[_Opened], tags=[f"box:{self.box_id}"]),
            *self.key_selectors(),
        ]

    @event(_Opened)
    def _(self, box_id: UUID, label: str) -> None:
        if self.recorded_under_key():
            self.box_id = box_id
            self.earlier = label

    def execute(self) -> None:
        """Replay a retry, and otherwise open the box."""
        if self.earlier is not None:
            if self.earlier != self.label:
                raise IdempotencyKeyReused
            self.replay()
            return
        self.trigger_event(
            _Opened,
            [f"box:{self.box_id}", *self.key_tags()],
            box_id=self.box_id,
            label=self.label,
        )


class _Fill(IdempotentSlice):
    """A command that may legitimately repeat."""

    def __init__(self, box_id: UUID, item: str, idempotency_key: UUID) -> None:
        super().__init__(idempotency_key)
        self.box_id = box_id
        self.item = item
        self.earlier: str | None = None

    def consistency_boundary(self) -> list[Selector]:
        """Select the box's items and whatever this key recorded."""
        return [
            Selector(types=[_Filled], tags=[f"box:{self.box_id}"]),
            *self.key_selectors(),
        ]

    @event(_Filled)
    def _(self, item: str) -> None:
        if self.recorded_under_key():
            self.earlier = item

    def execute(self) -> None:
        """Replay a retry, and otherwise add the item."""
        if self.earlier is not None:
            if self.earlier != self.item:
                raise IdempotencyKeyReused
            self.replay()
            return
        self.trigger_event(
            _Filled,
            [f"box:{self.box_id}", *self.key_tags()],
            box_id=self.box_id,
            item=self.item,
        )


@pytest.fixture
def app() -> Iterator[{ProjectName}App]:
    """Provide an application over an empty in-memory store."""
    with {ProjectName}App() as app:
        yield app


def _count(app: {ProjectName}App) -> int:
    return len(list(app.events.read()))


def test_a_retry_records_nothing_and_takes_the_original_id(
    app: {ProjectName}App,
) -> None:
    """The retry mints another id and answers with the first."""
    key, box_id = uuid4(), uuid4()
    position = app.do(_Open(box_id, "tools", key))
    app.do(_Open(uuid4(), "nails", uuid4()))  # Somebody else moves the head.

    retry = _Open(uuid4(), "tools", key)

    assert app.do(retry) == 0
    assert retry.box_id == box_id
    assert retry.replay_position is not None
    assert retry.replay_position >= position
    assert _count(app) == 2


def test_only_the_keys_own_event_is_a_replay(app: {ProjectName}App) -> None:
    """An equal event recorded under another key is not the original."""
    box_id = uuid4()
    app.do(_Fill(box_id, "saw", uuid4()))

    again = _Fill(box_id, "saw", uuid4())

    assert app.do(again) > 0
    assert again.replay_position is None


def test_a_key_reused_with_another_payload_is_refused(app: {ProjectName}App) -> None:
    """The earlier event's fields are compared with the request."""
    key, box_id = uuid4(), uuid4()
    app.do(_Fill(box_id, "saw", key))

    with pytest.raises(IdempotencyKeyReused):
        app.do(_Fill(box_id, "axe", key))

    assert _count(app) == 1


def test_a_concurrent_duplicate_conflicts_then_replays(app: {ProjectName}App) -> None:
    """Only the key's selector links two requests that mint different ids."""
    key = uuid4()
    first, second = _Open(uuid4(), "tools", key), _Open(uuid4(), "tools", key)
    app.repository.advance(first).execute()
    app.repository.advance(second).execute()
    app.save(first)

    with pytest.raises(IntegrityError):
        app.save(second)

    retry = _Open(uuid4(), "tools", key)
    assert app.do(retry) == 0
    assert retry.box_id == first.box_id


def test_a_principal_scopes_the_key(app: {ProjectName}App) -> None:
    """Two callers who send one key get two commands."""
    key, box_id = uuid4(), uuid4()
    with set_metadata({PRINCIPAL_ID_KEY: "alice"}):
        app.do(_Fill(box_id, "saw", key))
    with set_metadata({PRINCIPAL_ID_KEY: "bob"}):
        theirs = _Fill(box_id, "saw", key)
        assert app.do(theirs) > 0

    assert theirs.key_tags() == [f"idempotency:bob:{key}"]
    assert _Fill(box_id, "saw", key).key_tags() == [f"idempotency:{key}"]
```

---

## 4. `tests/integration/test_idempotency.py`

The same rules over HTTP, and how a webhook derives its key, through routes built for the
purpose. The last test needs the `client` fixture of `tests/integration/conftest.py`.

```python
# Copyright {YYYY} {ProjectAuthor}
"""Test idempotency keys over HTTP, through routes built for the purpose."""

from typing import TYPE_CHECKING, Annotated
from uuid import NAMESPACE_URL, UUID, uuid1, uuid4, uuid5

import pytest
from eventsourcing import Selector, event
from eventsourcing.pydantic import Decision
from fastapi import Depends, FastAPI, Response, status
from fastapi.testclient import TestClient

from snake_case({ProjectName}).shared import (
    COMMAND_RESPONSES,
    IDEMPOTENCY_KEY_HEADER,
    POSITION_HEADER,
    ApiModel,
    IdempotencyKey,
    IdempotencyKeyReused,
    IdempotentSlice,
    {ProjectName}App,
    command_response,
    install_idempotency,
    webhook_key,
)

if TYPE_CHECKING:
    from collections.abc import Iterator


class _Registered(Decision):
    """A thing was registered, only these tests record it."""

    thing_id: UUID
    name: str


class _Register(IdempotentSlice):
    """Register a thing."""

    def __init__(self, thing_id: UUID, name: str, idempotency_key: UUID) -> None:
        super().__init__(idempotency_key)
        self.thing_id = thing_id
        self.name = name
        self.earlier: str | None = None

    def consistency_boundary(self) -> list[Selector]:
        """Select the new thing and whatever this key recorded."""
        return [
            Selector(types=[_Registered], tags=[f"thing:{self.thing_id}"]),
            *self.key_selectors(),
        ]

    @event(_Registered)
    def _(self, thing_id: UUID, name: str) -> None:
        if self.recorded_under_key():
            self.thing_id = thing_id
            self.earlier = name

    def execute(self) -> None:
        """Replay a retry, and otherwise register the thing."""
        if self.earlier is not None:
            if self.earlier != self.name:
                raise IdempotencyKeyReused
            self.replay()
            return
        self.trigger_event(
            _Registered,
            [f"thing:{self.thing_id}", *self.key_tags()],
            thing_id=self.thing_id,
            name=self.name,
        )


class _Request(ApiModel):
    """A thing to register."""

    name: str


class _Response(ApiModel):
    """The registered thing's id."""

    thing_id: UUID


@pytest.fixture
def store() -> Iterator[{ProjectName}App]:
    """Provide the application that the probing routes record in."""
    with {ProjectName}App() as app:
        yield app


@pytest.fixture
def probe(store: {ProjectName}App) -> Iterator[TestClient]:
    """Serve a command route, a webhook route and a broken one."""
    app = FastAPI()
    install_idempotency(app)

    def run(name: str, key: UUID) -> Response:
        slice_ = _Register(uuid4(), name, key)
        recorded = store.do(slice_)
        body = _Response(thing_id=slice_.thing_id)
        return command_response(recorded, slice_, body)

    @app.post(
        "/things/register",
        status_code=status.HTTP_201_CREATED,
        response_model=_Response,
        responses=COMMAND_RESPONSES,
    )
    async def register(body: _Request, key: IdempotencyKey) -> Response:
        return run(body.name, key)

    @app.post("/webhooks/thing-registered", status_code=status.HTTP_201_CREATED)
    async def registered(
        body: _Request,
        key: Annotated[UUID, Depends(webhook_key("webhook-id"))],
    ) -> Response:
        return run(body.name, key)

    @app.post("/things/break")
    async def break_(_key: IdempotencyKey) -> None:
        raise RuntimeError

    with TestClient(app, raise_server_exceptions=False) as client:
        yield client


def _register(probe: TestClient, key: str, name: str = "lamp") -> Response:
    return probe.post(
        "/things/register",
        json={"name": name},
        headers={IDEMPOTENCY_KEY_HEADER: key},
    )


@pytest.mark.parametrize("retried", ["{}", '"{}"'])
def test_a_retry_answers_like_the_original(
    probe: TestClient,
    store: {ProjectName}App,
    retried: str,
) -> None:
    """The same status, position, id and echo, however the key is written."""
    key = str(uuid4())
    first = _register(probe, key)

    retry = _register(probe, retried.format(key.upper()))

    assert (first.status_code, retry.status_code) == (201, 201)
    assert retry.headers[POSITION_HEADER] == first.headers[POSITION_HEADER]
    assert retry.json() == first.json()
    assert retry.headers[IDEMPOTENCY_KEY_HEADER] == key
    assert len(list(store.events.read())) == 1


def test_a_reused_key_answers_422(probe: TestClient) -> None:
    """Problem+json with a link to the documentation, and the echo."""
    key = str(uuid4())
    _register(probe, key)

    response = _register(probe, key, name="desk")

    assert response.status_code == 422
    assert response.headers["Content-Type"] == "application/problem+json"
    assert response.headers["Link"].startswith('</docs>; rel="describedby"')
    assert response.json()["type"] == "idempotency_key_reused"
    assert response.json()["status"] == 422
    assert response.json()["instance"] == "/things/register"
    assert response.headers[IDEMPOTENCY_KEY_HEADER] == key


@pytest.mark.parametrize(
    ("headers", "problem"),
    [
        ({}, "idempotency_key_missing"),
        ({IDEMPOTENCY_KEY_HEADER: "order-42"}, "idempotency_key_malformed"),
        ({IDEMPOTENCY_KEY_HEADER: str(uuid1())}, "idempotency_key_malformed"),
    ],
)
def test_a_bad_key_answers_400(
    probe: TestClient,
    headers: dict[str, str],
    problem: str,
) -> None:
    """Nothing is echoed, as there is no key."""
    response = probe.post("/things/register", json={"name": "a"}, headers=headers)

    assert response.status_code == 400
    assert response.headers["Content-Type"] == "application/problem+json"
    assert response.json()["type"] == problem
    assert IDEMPOTENCY_KEY_HEADER not in response.headers


@pytest.mark.parametrize(
    ("path", "code"),
    [("/things/register", 422), ("/things/break", 500), ("/nowhere", 404)],
)
def test_errors_echo_the_key(probe: TestClient, path: str, code: int) -> None:
    """Validation, an unhandled error and an unknown path all carry it."""
    key = str(uuid4())

    response = probe.post(path, json={}, headers={IDEMPOTENCY_KEY_HEADER: key})

    assert response.status_code == code
    assert response.headers[IDEMPOTENCY_KEY_HEADER] == key


def test_a_redelivered_webhook_replays(
    probe: TestClient,
    store: {ProjectName}App,
) -> None:
    """The key comes from the path and the delivery id, and is not echoed."""
    headers = {"webhook-id": "msg_1", IDEMPOTENCY_KEY_HEADER: str(uuid4())}
    path = "/webhooks/thing-registered"

    first = probe.post(path, json={"name": "lamp"}, headers=headers)
    again = probe.post(path, json={"name": "lamp"}, headers=headers)

    assert (first.status_code, again.status_code) == (201, 201)
    assert again.json() == first.json()
    assert IDEMPOTENCY_KEY_HEADER not in again.headers
    (recorded,) = store.events.read()
    key = uuid5(uuid5(NAMESPACE_URL, path), "msg_1")
    assert f"idempotency:{key}" in recorded.tags
    assert not any("msg_1" in tag for tag in recorded.tags)


@pytest.mark.parametrize(
    ("headers", "code"),
    [
        ({}, 400),
        ({"webhook-id": ""}, 400),
        ({"webhook-id": "x" * 255}, 201),
        ({"webhook-id": "x" * 256}, 400),
    ],
)
def test_the_delivery_id_is_bounded(
    probe: TestClient,
    headers: dict[str, str],
    code: int,
) -> None:
    """From 1 to 255 characters."""
    response = probe.post(
        "/webhooks/thing-registered",
        json={"name": "lamp"},
        headers=headers,
    )

    assert response.status_code == code


def test_the_app_echoes_keys(client: TestClient) -> None:
    """`create_app()` installs idempotency."""
    key = str(uuid4())

    response = client.post("/nowhere", headers={IDEMPOTENCY_KEY_HEADER: key})

    assert response.headers[IDEMPOTENCY_KEY_HEADER] == key
```

---

## 5. Dependencies

Nothing to add: the project template already declares `fastapi`, `eventsourcing`, and
`httpx2` in the `integration` dependency group.
