# Materialized State View

Steps 3–7 for the **materialized** approach: a background subscription
consumes events as they are recorded and updates a standalone read model. The
FastAPI route only ever reads that model — it never touches the event store.
Read this only after Step 1 of `SKILL.md` selected this approach.

> **The central-application pattern applies here too.** Command slices, on-demand
> views, materialized views and automations all work on the one event store of
> `{ProjectName}App` (see `.build-kit/CLAUDE.md` → *Application wiring*). A slice
> never builds an `EventProcessor`, a processing thread or an upstream
> application. It exports `create_policy()` and registers that with
> `Processors`, which builds the processor over `processor_app()`, runs it under
> `supervise()` and rebuilds it after an error (`.build-kit/CLAUDE.md` →
> *Projection runners*).

The view is kept up to date by an `eventsourcing.ReadModelPolicy` subclass,
whose `process_event(envelope, tracking)` writes to the policy's `read_model`, a
tracking recorder. An `EventProcessor` subscribes to the application after the
position the view has tracked, and calls `process_event` for each event. The
FastAPI lifespan registers the slice and yields the **view** to the route.

The view is a tracking recorder, and **which concrete recorder backs it is a
deployment choice, not a design choice** — see *Choosing the view's backend*
below. Write the view as an abstract interface plus one implementation per
backend you actually deploy; everything downstream (policy, route, tests)
depends only on the interface.

```text
run_command(app, slice)                    (write side, unchanged)
    │  appends Tagged events to the event store
    ▼
EventProcessor                             (threads of its own, under supervise())
    │  app.subscribe(after=view.max_tracked_position(name), topics=policy.topics)
    ▼
{SliceName}Policy.process_event(envelope, tracking)
    │  calls one view method that records `tracking` with the change,
    │  or read_model.insert_tracking_info(tracking)
    ▼
{SliceName}View (AbstractTrackingRecorder) (the materialized state)
    │  in memory: processed in the API · Postgres: processed in the worker
    ▼
GET route reads {SliceName}View            (no event-store access)
```

---

## Choosing the view's backend

`{SliceName}View` extends
`eventsourcing.persistence.common.AbstractTrackingRecorder`. The library ships
two concrete tracking recorders usable with a DCB application:

| Recorder | Module | Use for |
|----------|--------|---------|
| `POPOTrackingRecorder` | `eventsourcing.popo` | In-memory. The default, and what every test in Steps 5–6 uses. Lost on process exit. |
| `PostgresTrackingRecorder` | `eventsourcing.postgres` | Durable, shared across processes. Production. |

> The library also ships a `SQLiteTrackingRecorder`, but **do not use it here.**
> SQLite still has no DCB factory, only `SQLiteStreamsFactory`, so a
> `DcbApplication` cannot run on it — and a durable view paired with a
> non-durable event store buys nothing. POPO and Postgres are the two supported
> options.

**The backend is chosen per view, by environment.** No code changes to move a
view: `create_policy()` (Step 3) calls
`{SliceName}Policy.construct(view_class)`, which builds the view through the
factory named by the **`PERSISTENCE_MODULE` environment variable**. So:

- The view class must subclass the concrete recorder that the factory builds: the
  POPO factory asserts `POPOTrackingRecorder`, the Postgres factory
  `PostgresTrackingRecorder`. That is why `create_policy()` picks the class from
  `_VIEW_CLASSES` with the same lookup the factory makes, and fails with a
  message naming the variable to set when the module has no implementation,
  instead of tripping the factory's bare `assert`.
- The environment is **name-scoped to the policy's `default_context_name`**.
  `Environment.get` tries `{NAME}_{KEY}`, with the name upper-cased, before the
  bare `{KEY}`, so `upper_snake_case({SliceName})_PERSISTENCE_MODULE` configures
  *this view* without touching the application's own persistence. The view and
  the event store can sit on different backends.
- **`env` scopes the view only.** The event store is configured where
  `{ProjectName}App` reads its settings, under `{ProjectName}App`'s context name
  in upper case, as `compose.yaml` does.

Unset, every view is in memory. A deployment moves one view by setting its
prefixed variable, while the others stay in memory.

**The backend also decides where the view is processed** (`.build-kit/CLAUDE.md`
→ *Projection runners*). An in-memory view is processed in every API process
that serves it. A Postgres view is processed in the worker, and the API only
reads it; over an in-memory event store the API processes it too. The slice
registers the same way in both entrypoints and never asks which it got.

Default to **POPO only** unless the slice definition asks for durability. Write
the Postgres implementation only when it is actually deployed — an unused
second implementation is dead code that still has to be maintained. The
abstract `{SliceName}View` interface is what makes adding it later cheap.

### Backend-specific mechanics

The two implementations do not share a locking or persistence idiom — do not
copy one into the other:

| | POPO | Postgres |
|---|---|---|
| Mutual exclusion | `with self._database_lock:` (an `RLock`, POPO-only — it does not exist on the SQL recorders) | a database transaction: `with self.datastore.transaction(commit=True) as curs:` |
| Recording tracking | `self._insert_tracking_info(tracking)` | `self._insert_tracking_info(curs, tracking)` — takes the cursor, so the entry and its tracking row commit atomically |
| Duplicate-tracking check | call `self._assert_tracking_uniqueness(tracking)` yourself, before any change | `_insert_tracking_info` raises `IntegrityError` |
| A method that raises halfway | nothing rolls back, so validate before mutating | the transaction rolls back |
| Extra tables | none — plain Python containers on `self` | append `CREATE TABLE IF NOT EXISTS ...` to `self.sql_create_statements` in `__init__`; the factory calls `create_table()` when `CREATE_TABLE` is not disabled |

In both cases the point is the same: **the entry and its tracking position must
be persisted in one atomic step**, so a crash or an error can't leave the view
holding data whose position was never recorded (or vice versa). That is what
`add_entry` takes a `tracking` argument for.

**A POPO view method validates before it mutates.** After an error the
supervisor rebuilds the processor over the same in-memory view, and the new one
delivers the failed event again. A dictionary does not roll back, so a change
made before the error is still there, and is made a second time. Do everything
that can raise first — `_assert_tracking_uniqueness`, lookups, parsing,
computing the new value — then change the state, then record the position.

---

## Step 3 — Create `projection.py`

File: `src/snake_case({ProjectName})/context/snake_case({Context})/slice/snake_case({SliceName})/projection.py`

Four pieces live here: the view's abstract interface, its concrete
implementation(s), the policy that feeds it, and the module-level
`create_policy()` that `main.py`, `worker.py` (Step 7) and the tests (Steps 5–6)
call.

**`create_policy()` is called many times, and must stay safe to call.** The API
calls it once for the view its routes read. An in-memory view's processor is
rebuilt over that same policy, and a Postgres view's processor calls it again at
every build. So it holds no state of its own, and it takes no required argument.

A materialized view has no per-entity replay boundary at query time. Its
policy's `topics` are the only filter: `process_event` fires for *every* recorded
event of those types, and the view itself decides how to key its state, by an id
carried on the event body. Events of other types are never delivered, so the
view's position never advances to them.

```python
from abc import abstractmethod
from collections import defaultdict
from dataclasses import dataclass
from typing import TYPE_CHECKING, override

from eventsourcing import ReadModelPolicy, Tagged, TrackingInfo
from eventsourcing.common import Environment
from eventsourcing.errors import InfrastructureFactoryError
from eventsourcing.persistence.common import AbstractTrackingRecorder
from eventsourcing.persistence.streams import StreamsInfrastructureFactory
from eventsourcing.popo import POPOTrackingRecorder
from eventsourcing.pydantic import Decision
from eventsourcing.utils import get_topic

from snake_case({ProjectName}).context.snake_case({Context}).events import {EventName}
from snake_case({ProjectName}).shared import consumer_span

if TYPE_CHECKING:
    from uuid import UUID

    from eventsourcing.utils import EnvType


@dataclass
class {EntryName}:
    """A single entry projected into the {SliceName} view."""

    first_field: str
    second_field: int


class {SliceName}View(AbstractTrackingRecorder):
    """Abstract materialized view for {SliceName}."""

    @abstractmethod
    def get_entries(self, entity_id: UUID) -> list[{EntryName}] | None:
        """Return the entries for `entity_id`, or None if none were ever recorded."""

    @abstractmethod
    def add_entry(
        self,
        entity_id: UUID,
        entry: {EntryName},
        tracking: TrackingInfo,
    ) -> None:
        """Append an entry for `entity_id`, atomically with the tracking position."""


class POPO{SliceName}View(POPOTrackingRecorder, {SliceName}View):
    """In-memory {SliceName} view, backed by the POPO tracking recorder."""

    def __init__(self) -> None:
        super().__init__()
        self._entries: dict[UUID, list[{EntryName}]] = defaultdict(list)

    def get_entries(self, entity_id: UUID) -> list[{EntryName}] | None:
        """Return the entries for `entity_id`, or None if none were ever recorded."""
        with self._database_lock:
            if entity_id not in self._entries:
                return None
            return list(self._entries[entity_id])

    def add_entry(
        self,
        entity_id: UUID,
        entry: {EntryName},
        tracking: TrackingInfo,
    ) -> None:
        """Append an entry for `entity_id`, atomically with the tracking position."""
        with self._database_lock:
            # Whatever can raise comes first: nothing here rolls back.
            self._assert_tracking_uniqueness(tracking)
            self._entries[entity_id].append(entry)
            self._insert_tracking_info(tracking)


class {SliceName}Policy(ReadModelPolicy[Tagged[Decision], {SliceName}View]):
    """Keep the {SliceName} view up to date."""

    default_context_name = "snake_case({SliceName})"
    topics = (get_topic({EventName}),)

    @override
    def process_event(
        self,
        envelope: Tagged[Decision],
        tracking: TrackingInfo,
    ) -> None:
        """Dispatch on decision type and update the view, or just track the position."""
        with consumer_span(envelope, "snake_case({SliceName})"):
            match envelope.decision:
                case {EventName}(
                    entity_id=entity_id,
                    first_field=first_field,
                    second_field=second_field,
                ):
                    self.read_model.add_entry(
                        entity_id,
                        {EntryName}(
                            first_field=first_field,
                            second_field=second_field,
                        ),
                        tracking,
                    )
                case _:
                    self.read_model.insert_tracking_info(tracking)


# This view's implementations, by the persistence module that builds them.
# Add an entry only together with the class it names.
_VIEW_CLASSES: dict[str, type[{SliceName}View]] = {
    "eventsourcing.popo": POPO{SliceName}View,
}


def create_policy(
    view_class: type[{SliceName}View] | None = None,
    env: EnvType | None = None,
) -> {SliceName}Policy:
    """
    Build the {SliceName} policy and its view.

    With no `view_class`, the implementation follows this view's persistence
    module, so each deployment picks it by environment alone.
    """
    environment = Environment.with_os_environ(
        {SliceName}Policy.default_context_name,
        env,
    )
    if view_class is None:
        # The same lookup the factory makes: the prefixed variable, then the
        # bare one, then the in-memory default.
        module = (
            environment.get(StreamsInfrastructureFactory.PERSISTENCE_MODULE)
            or "eventsourcing.popo"
        )
        try:
            view_class = _VIEW_CLASSES[module]
        except KeyError:
            msg = (
                f"{SliceName} has no view for persistence module {module!r}; set "
                f"{environment.name.upper()}_PERSISTENCE_MODULE to one "
                f"of {sorted(_VIEW_CLASSES)}."
            )
            raise InfrastructureFactoryError(msg) from None
    return {SliceName}Policy.construct(view_class, env=env)
```

> The template omits the copyright header and module docstring for brevity. Every
> real file needs them (`.build-kit/CLAUDE.md` → *Pre-commit compliance rules*).

**A reader keeps the policy, not only its `read_model`.** A Postgres view's
connection pool belongs to the policy, and a policy that is garbage-collected
closes it. `Processors` holds every view policy until shutdown; code that calls
`create_policy()` itself, such as a test, keeps the policy in a variable.

### Optional — a Postgres-backed implementation

Add this **only if the slice is deployed with a durable view**; otherwise the
POPO implementation above is the whole story. Note how it differs from the POPO
version on every point in the *Backend-specific mechanics* table:

```python
from eventsourcing.postgres import PostgresTrackingRecorder
from psycopg.sql import SQL, Identifier

if TYPE_CHECKING:
    from eventsourcing.postgres import PostgresDatastore


class Postgres{SliceName}View(PostgresTrackingRecorder, {SliceName}View):
    """Durable {SliceName} view, backed by the Postgres tracking recorder."""

    def __init__(self, datastore: PostgresDatastore, **kwargs) -> None:
        # Append the DDL *after* super().__init__(): PostgresRecorder.__init__
        # assigns `sql_create_statements` a fresh list, so an earlier append is
        # silently discarded and the entries table is never created.
        super().__init__(datastore, **kwargs)
        self.entries_table_name = "snake_case({SliceName})_entries"
        self.check_identifier_length(self.entries_table_name)
        self.sql_create_statements.append(
            SQL(
                "CREATE TABLE IF NOT EXISTS {0}.{1} ("
                "entity_id uuid, position bigint, "
                "first_field text, second_field bigint)",
            ).format(
                Identifier(self.datastore.schema),
                Identifier(self.entries_table_name),
            ),
        )

    def get_entries(self, entity_id: UUID) -> list[{EntryName}] | None:
        """Return the entries for `entity_id`, or None if none were ever recorded."""
        with self.datastore.transaction(commit=False) as curs:
            curs.execute(
                SQL(
                    "SELECT first_field, second_field FROM {0}.{1} "
                    "WHERE entity_id = %s ORDER BY position",
                ).format(
                    Identifier(self.datastore.schema),
                    Identifier(self.entries_table_name),
                ),
                (entity_id,),
            )
            rows = curs.fetchall()
        if not rows:
            return None
        return [
            {EntryName}(
                first_field=row["first_field"],
                second_field=row["second_field"],
            )
            for row in rows
        ]

    def add_entry(
        self,
        entity_id: UUID,
        entry: {EntryName},
        tracking: TrackingInfo,
    ) -> None:
        """Append an entry for `entity_id`, atomically with the tracking position."""
        with self.datastore.transaction(commit=True) as curs:
            self._insert_tracking_info(curs, tracking)
            curs.execute(
                SQL("INSERT INTO {0}.{1} VALUES (%s, %s, %s, %s)").format(
                    Identifier(self.datastore.schema),
                    Identifier(self.entries_table_name),
                ),
                (entity_id, tracking.position, entry.first_field, entry.second_field),
            )
```

The `datastore` argument is supplied by the Postgres factory, which also passes a
`tracking_table_name` derived from the policy's `default_context_name` and calls
`create_table()` — so `__init__` must accept and forward `**kwargs` rather than
fixing its own signature. **Leave `**kwargs` unannotated**
(`.build-kit/CLAUDE.md` → *Pre-commit compliance rules*). Closing the policy
closes the connection pool, so the view has no `close()` of its own.

**`_insert_tracking_info` comes first in a mutating method**, before any domain
statement. It is the Postgres counterpart to POPO's explicit
`_assert_tracking_uniqueness` guard: a redelivered event raises `IntegrityError`
there and the transaction rolls back, so the redelivery does no domain work.

To deploy it, register it in `_VIEW_CLASSES` and select it in `compose.yaml`, in
the environment that the `app` and `worker` services share (`&app-environment`):

```python
_VIEW_CLASSES: dict[str, type[{SliceName}View]] = {
    "eventsourcing.popo": POPO{SliceName}View,
    "eventsourcing.postgres": Postgres{SliceName}View,
}
```

```yaml
      # compose.yaml, the app service's environment: this view only.
      upper_snake_case({SliceName})_PERSISTENCE_MODULE: "eventsourcing.postgres"
```

The commit-scope guard rejects `compose.yaml` in a slice commit, so commit that
line on its own.

The view reads its connection settings through the same prefix and falls back
to the shared `POSTGRES_*` variables compose already sets. Never hard-code
credentials in the module.

**The event store must be durable too.** Positions in an in-memory store start
again at 1 after a restart, so a durable view would skip every new event up to
the position it had already tracked. The event store's module is
`eventsourcing_umadb`, which `compose.yaml` sets, or `eventsourcing.postgres`.

Both tables are created on first use: the factory names the tracking table
`snake_case({SliceName})_tracking` and calls `create_table()`, which also runs the
entries-table statement registered in `__init__`.

The test suites stay on POPO and need no database. To test the Postgres class,
add a module beside the slice's acceptance test that skips unless a Postgres
server is configured, builds the policy with
`create_policy(env={"upper_snake_case({SliceName})_PERSISTENCE_MODULE": "eventsourcing.postgres"})`,
keeps it in a fixture that closes it, and starts from empty tables.

### Notes on the template

`.build-kit/CLAUDE.md` → *Projections (materialized views)* covers the rules this
template relies on — `default_context_name`, `topics`, matching on
`envelope.decision`, the mandatory `case _:` wildcard, and persisting `tracking`
on every branch. Slice-specific points:

- **`default_context_name` is the snake_case slice name**, the same name the
  slice registers under, so it lines up with the route and module naming used
  everywhere else in this skill.
- **`create_policy()` with no arguments builds the POPO view** when nothing in
  the environment says otherwise. A deployment moves the view with
  `upper_snake_case({SliceName})_PERSISTENCE_MODULE` without touching this
  module.
- **Keep `{SliceName}View` abstract and depend on it everywhere.** The policy is
  typed with `{SliceName}View` and the route depends on it, never on a concrete
  recorder — that is what lets the backend change without touching either.
- **Entity keying is application-level, not DCB-level.** There is no
  per-request consistency boundary here — `add_entry`/`get_entries` key by
  whatever id field the event carries (`entity_id` in the template). Take that
  id straight from the event's `case` pattern; do not invent a tag-derived key.
  An id this backend minted is a `UUID`; one an external system chose stays a
  `str`.
- **An event's own identity is on the envelope**, as `envelope.event_id`. Use it
  only when the read model has a field for it.

### Instrumenting `process_event`

`consumer_span` wraps the whole `match`, and is the only telemetry a view needs.
It extracts the `traceparent` the writing command left in `envelope.metadata`,
and — when that context is valid — opens a `SpanKind.CONSUMER` span carrying a
`Link` back to it.

- **A link, not a child span.** The producing request finished long ago, and
  this runs on a bare `threading.Thread` that inherits no contextvars, so there
  is no ambient context to be a child *of*. `.build-kit/CLAUDE.md` → *Observability*.
- **Nothing swallows the exception.** The span records it and it propagates, so
  the processor stops and the supervisor rebuilds it. A policy that logs an error
  and advances past a poison event diverges from the log permanently while
  `/livez` and `/readyz` both still report 200.
- **Wrapping does not change the tracking rules.** Every branch inside the span
  still persists `tracking`, wildcard included, or
  `wait_for_tracked_position()` times out.
- **Events written before instrumentation carry no `traceparent`.** The span is
  then unlinked rather than absent; that is expected, not a bug to code around.

### Read-model complexity guide

Every collection is keyed by entity id inside the view rather than scoped by a
replay boundary. Shapes below are the POPO implementation; the Postgres
equivalent is a table keyed on `entity_id`, and the abstract interface is
identical either way:

| Scenario | POPO view shape | Postgres equivalent |
|----------|-----------------|---------------------|
| Single-entity presence check | `dict[UUID, bool]` or `dict[UUID, {EntryName}]`, `get_entry` returns `None` for "never seen" | one row per entity, `entity_id` primary key |
| Append-only list per entity | `dict[UUID, list[{EntryName}]]`, as above | many rows per entity, index on `entity_id` |
| Count / aggregate per entity | `dict[UUID, int]`, computed and then assigned in one view method | `INSERT ... ON CONFLICT (entity_id) DO UPDATE SET n = n + 1` |
| System-wide singleton (rare) | a single attribute guarded by `self._database_lock` | a one-row table; justify it in the docstring, same as an empty-tags selector |

---

## Step 4 — Create `routes.py`

File: `src/snake_case({ProjectName})/context/snake_case({Context})/slice/snake_case({SliceName})/routes.py`

The route depends on the **view**, not the application — the whole point of
materializing is that a query never touches the event store. `Processors` builds
the view once per process in the app's lifespan (Step 7), and it reaches the
route through `request.state`, exactly like `get_application` reads
`request.state.dcb_app`. The view is the stable object: processors come and go
under the supervisor.

```python
from typing import Annotated
from uuid import UUID  # noqa: TC003

from fastapi import APIRouter, Depends, HTTPException, Path, Request, Response, status

from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).projection import (
    {SliceName}View,  # noqa: TC001
)
from snake_case({ProjectName}).shared import (
    NOT_FOUND_RESPONSE,
    VIEW_RESPONSES,
    ApiModel,
    PositionAtLeast,
    is_behind,
    materialized_position,
    require_dog_owner_self,  # the slice's actor rule
    too_early,
    view_headers,
)

router = APIRouter(tags=["dogs"])  # the entity, pluralised — see SKILL.md step 5


def get_snake_case({SliceName})_view(request: Request) -> {SliceName}View:
    """Return the {SliceName} view that the lifespan yields."""
    return request.state.snake_case({SliceName})_view


class {EntryName}Response(ApiModel):
    """A single entry in the {SliceName} response."""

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
    response_model=list[{EntryName}Response],
    operation_id="snake_case({SliceName})",
    responses={**VIEW_RESPONSES, status.HTTP_404_NOT_FOUND: NOT_FOUND_RESPONSE},
)
def snake_case({SliceName})(
    dog_id: Annotated[UUID, Path(alias="dogId")],
    response: Response,
    view: Annotated[{SliceName}View, Depends(get_snake_case({SliceName})_view)],
    position_at_least: PositionAtLeast = None,
) -> list[{EntryName}Response] | Response:
    """{One-line description of the endpoint}."""
    position = materialized_position(view)
    if is_behind(position, position_at_least):
        return too_early(position)
    entries = view.get_entries(dog_id)
    if entries is None:
        msg = f"{dog_id} not found"
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=msg,
            headers=view_headers(position),
        )
    response.headers.update(view_headers(position))
    return [
        {EntryName}Response(
            first_field=entry.first_field,
            second_field=entry.second_field,
        )
        for entry in entries
    ]
```

Notes on the template:

- **The route is `def`, not `async def`.** A Postgres view answers
  `get_entries` and `max_tracked_position` with blocking queries, which in an
  `async def` route would stall the event loop for every other request. FastAPI
  runs a `def` route in its thread pool. Keep it `def` for an in-memory view too,
  so switching the backend never changes the route. Dependencies such as the
  `require_*` rule stay `async def`; FastAPI runs them on the loop either way.
- **No `@lru_cache`'d factory here.** There is nothing to cache — the view is a
  long-lived object built once by the lifespan, not something a dependency
  function constructs per call.
- **The router carries no `prefix`; the full path goes on the decorator.** One
  greppable path string per slice and no path parameter hidden in a prefix. The
  slice name lives on in `operation_id=`, which is what links the endpoint back
  to the slice in the generated spec; `tags=` groups the endpoint by entity
  instead, and is deliberately shared with other slices. Regenerate the spec once
  the router is wired in (Step 7; `.build-kit/CLAUDE.md` → *The OpenAPI spec is
  the source of truth*).
- **The path parameter takes the entity's own name** as `slice.json` writes it
  (`dogId`), not a generic `entityId`; the handler argument stays `dog_id` through
  `Path(alias="dogId")`, and the `require_*` dependency declares the same alias.
  The view's internal `get_entries(...)` interface is unaffected — that is the
  view's own API, not the public one.
- **An id this backend minted is typed `UUID`**, on the path parameter and in the
  view, so a malformed one answers 422. An id an external system chose stays
  `str`.
- **The response body is camelCase on the wire.** `{EntryName}Response`
  subclasses `ApiModel`, so `first_field` is sent as `firstField`
  (`.build-kit/CLAUDE.md` → *API names*).
- **`request.state`, never `request.app.state`.** The latter is a `State()` built
  in `Starlette.__init__` that never receives lifespan state, so reading from it
  raises `AttributeError` at request time (see `.build-kit/CLAUDE.md` → *Application
  wiring*). Step 6 needs no `dependency_overrides` for the view: it runs against
  the real app, whose lifespan populates this key.
- **This view can answer 425 to a position it will only reach later.** Its
  processor records positions only for the events in `topics`, so a requested
  position whose last event is of another type waits for the next event the view
  reads. The kit accepts this (`.build-kit/CLAUDE.md` -> *View positions*): a
  client sends back its own command's position, whose events are usually the
  ones this view reads. Say so in the route's docstring, and add no workaround.
- **Read the position *before* `get_entries`, not after.** The processor runs
  concurrently with this handler, so reading it afterwards could report a
  position newer than the entries just returned — the client would then believe
  a write it cannot see has been reflected. Reading first can only understate,
  which is the safe direction.
- **`materialized_position` reads `max_tracked_position` under the application's
  context name**, which the processor tracks under. It reads that name off the
  `{ProjectName}App` **class**, which is why this route depends on the view alone
  and needs no `get_application` (`.build-kit/CLAUDE.md` → *View positions*).
  Never re-declare that string here.
- **The precondition check comes before `get_entries`, so 425 outranks 404.**
  This is the one place staleness is genuinely distinguishable from absence — a
  materialized view really can lag, unlike an on-demand one. A caller that sends
  `X-Sequence-Position-AtLeast` gets 425 while the view catches up and 404 only
  when the entity truly has no events. A caller that omits the header still
  cannot tell the two apart; that is the documented cost of omitting it, not a
  defect to work around. Either way, **do not add retry or backoff logic in the
  route** — the client polls, the server answers immediately (`SKILL.md` → *The
  position contract*).
- **All three responses carry `X-Sequence-Position`.** The injected
  `response: Response` covers the 200 only — its headers are discarded when the
  handler raises or returns a `Response` of its own, hence `headers=` on the
  `HTTPException` and `too_early()` building its own. `view_headers()` also emits
  `Cache-Control: no-store`, which is required rather than tidy.
- **`response_model=` must stay explicit.** The return annotation is a union with
  `Response`, which FastAPI cannot derive a schema from. The position rides in a
  header precisely so no body has to be wrapped in an envelope.
- **This route returns a list and still 404s, which is not a contradiction of the
  collection rule.** It is scoped to *one* entity, and `get_entries` distinguishes
  "never recorded" (`None`) from "recorded, currently empty" (`[]`) — so absence
  is real here. A view with no parent entity to be absent (a catalogue, a search)
  has nothing to 404 on: it answers 200 with an empty list and drops both the
  `HTTPException` and the `NOT_FOUND_RESPONSE` entry. Preserve that `None`/`[]`
  distinction in the view interface, or the 404 silently becomes unreachable.
- Status codes follow the *Error mapping* table in `SKILL.md`.

### Collection endpoints

If the view exposes a list (e.g. "all licences for an organisation"), the
template above already does this — `get_entries` returns `list[...] | None`.
For a single-entity scalar view, change `get_entries`/`add_entry` to
`get_entry`/`set_entry` and return one `{EntryName}Response`, mirroring the
"Single-entity presence check" row in the complexity guide.

---

## Step 5 — Acceptance tests (policy-level)

File: `tests/acceptance/snake_case({Context})/snake_case({SliceName})/test_snake_case({SliceName}).py`

GWT cannot drive a policy (see `.build-kit/CLAUDE.md` → *Testing DCB code*), so
acceptance tests build the policy with its POPO view through `create_policy()`
and call `process_event` themselves — no `EventProcessor`, no background thread:

```python
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from eventsourcing import IntegrityError, Tagged, TrackingInfo
from eventsourcing.pydantic import Decision

from snake_case({ProjectName}).context.snake_case({Context}).events import {EventName}
from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).projection import (
    {EntryName},
    create_policy,
)
from snake_case({ProjectName}).shared import {ProjectName}App

if TYPE_CHECKING:
    from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).projection import (
        {SliceName}Policy,
    )

# The name the processor tracks under, and the one the route reads.
_CONTEXT = {ProjectName}App.default_context_name


class _Unrelated(Decision):
    """An event this view does not project."""


@pytest.fixture
def entity_id() -> UUID:
    """Provide the id of the entity under test."""
    return uuid4()


@pytest.fixture
def policy() -> {SliceName}Policy:
    """Provide the policy over an empty view."""
    return create_policy()


@pytest.fixture
def recorded(entity_id: UUID) -> Tagged[{EventName}]:
    """Provide a recorded {EventName}."""
    return Tagged(
        decision={EventName}(entity_id=entity_id, first_field="a", second_field=1),
        tags=[f"{{entity_kind}}:{entity_id}"],
    )


def test_snake_case({SliceName})_projects_snake_case({EventName})(
    policy: {SliceName}Policy,
    recorded: Tagged[{EventName}],
    entity_id: UUID,
) -> None:
    """Processing {EventName} adds an entry and tracks the position."""
    policy.process_event(recorded, TrackingInfo(_CONTEXT, 1))

    assert policy.read_model.get_entries(entity_id) == [
        {EntryName}(first_field="a", second_field=1),
    ]
    assert policy.read_model.max_tracked_position(_CONTEXT) == 1


def test_snake_case({SliceName})_reports_absent_when_no_events(
    policy: {SliceName}Policy,
    entity_id: UUID,
) -> None:
    """An entity with no processed events is absent, not an empty list."""
    assert policy.read_model.get_entries(entity_id) is None


def test_snake_case({SliceName})_tracks_an_event_it_ignores(
    policy: {SliceName}Policy,
    entity_id: UUID,
) -> None:
    """An event of another type changes nothing but the position."""
    policy.process_event(
        Tagged(decision=_Unrelated(), tags=[]),
        TrackingInfo(_CONTEXT, 1),
    )

    assert policy.read_model.get_entries(entity_id) is None
    assert policy.read_model.max_tracked_position(_CONTEXT) == 1


def test_snake_case({SliceName})_leaves_the_view_unchanged_on_failure(
    policy: {SliceName}Policy,
    recorded: Tagged[{EventName}],
    entity_id: UUID,
) -> None:
    """A position already tracked is refused before anything changes."""
    policy.process_event(recorded, TrackingInfo(_CONTEXT, 1))

    with pytest.raises(IntegrityError):
        policy.process_event(recorded, TrackingInfo(_CONTEXT, 1))

    assert policy.read_model.get_entries(entity_id) == [
        {EntryName}(first_field="a", second_field=1),
    ]
```

### Acceptance-test notes

- **Construct `TrackingInfo(context_name, position)` yourself**, with strictly
  increasing positions across events, as the processor would. A position that is
  not greater than the last one raises `IntegrityError` from `eventsourcing`.
- **Assert on `policy.read_model` and its `max_tracked_position`.**
- **Suites run on POPO**, even when the slice also ships a Postgres
  implementation: with nothing configured, `create_policy()` builds the POPO
  view, which needs no server and no cleanup. The behaviour under test is the
  policy's dispatch, which is backend-independent by construction. The Postgres
  class gets the opt-in test described with it in Step 3.
- **This bypasses `topics` filtering entirely.** Calling `process_event`
  directly means the test is responsible for which events it sends. Sending one
  of another type is still valid and useful: it proves the `_` branch tracks the
  position.
- **Add a test for each error your view methods can raise**, asserting that the
  view is unchanged afterwards.

---

## Step 6 — Integration tests (API-level, against the real app)

File: `tests/integration/snake_case({Context})/test_snake_case({SliceName}).py`

These prove the FastAPI route, the processor the lifespan started and the event
store work together end-to-end, including waiting for the processing thread to
catch up. **Send and assert camelCase keys**, as a client would.

**Use the shared `client` and `dcb_app` fixtures from
`tests/integration/conftest.py`** — never a local `FastAPI()` (see
`.build-kit/CLAUDE.md` → *Test layout*). Once Step 7 registers this slice in the
lifespan, that is also the only way to exercise the wiring you actually ship.

**Seed through `dcb_app`, and wait on the view.** `dcb_app.events.append([...])`
returns the position of what it appended, and
`view.wait_for_tracked_position(...)` blocks until the processor has tracked it.
Never `time.sleep`, and never write into the view from a test: the processor
records the same positions, and whichever write loses raises `IntegrityError`.

```python
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from eventsourcing import Tagged

from snake_case({ProjectName}).context.snake_case({Context}).events import {EventName}
from snake_case({ProjectName}).shared import (
    POSITION_AT_LEAST_HEADER,
    POSITION_HEADER,
    {ProjectName}App,
)

if TYPE_CHECKING:
    from fastapi.testclient import TestClient

    from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).projection import (
        {SliceName}View,
    )


@pytest.fixture
def view(client: TestClient) -> {SliceName}View:
    """Return the materialized view that the lifespan yields."""
    return client.app_state["snake_case({SliceName})_view"]


@pytest.fixture
def entity_id() -> UUID:
    """Provide the id of the entity under test."""
    return uuid4()


@pytest.fixture
def path(entity_id: UUID) -> str:
    """Provide the view's address for that entity."""
    return f"/dogs/{entity_id}/profile"


@pytest.fixture
def prior_thing(
    dcb_app: {ProjectName}App,
    view: {SliceName}View,
    entity_id: UUID,
) -> {EventName}:
    """Seed the fact this view projects, and wait for it to be projected."""
    decision = {EventName}(entity_id=entity_id, first_field="a", second_field=1)
    tags = [f"{{entity_kind}}:{entity_id}"]
    position = dcb_app.events.append([Tagged(decision=decision, tags=tags)])
    view.wait_for_tracked_position(
        {ProjectName}App.default_context_name,
        position,
        timeout=5,
    )
    return decision


def test_snake_case({SliceName})_missing_entity_returns_404(
    client: TestClient,
    path: str,
) -> None:
    """Over an empty store there is no entity, and no position to report."""
    response = client.get(path)

    assert response.status_code == 404
    assert POSITION_HEADER not in response.headers


def test_snake_case({SliceName})_returns_projected_entries(
    client: TestClient,
    path: str,
    prior_thing: {EventName},
) -> None:
    """After the view catches up, the route returns the projected entries."""
    response = client.get(path)

    assert response.status_code == 200
    assert response.json() == [
        {
            "firstField": prior_thing.first_field,
            "secondField": prior_thing.second_field,
        },
    ]


def test_snake_case({SliceName})_isolates_other_entities(
    client: TestClient,
    dcb_app: {ProjectName}App,
    view: {SliceName}View,
    path: str,
    prior_thing: {EventName},
) -> None:
    """Another entity's events do not leak into this entity's view."""
    other = uuid4()
    decision = {EventName}(entity_id=other, first_field="b", second_field=2)
    position = dcb_app.events.append(
        [Tagged(decision=decision, tags=[f"{{entity_kind}}:{other}"])],
    )
    view.wait_for_tracked_position(
        {ProjectName}App.default_context_name,
        position,
        timeout=5,
    )

    response = client.get(path)

    assert response.json() == [
        {
            "firstField": prior_thing.first_field,
            "secondField": prior_thing.second_field,
        },
    ]


def test_snake_case({SliceName})_malformed_id_answers_422(client: TestClient) -> None:
    """The id is a UUID."""
    response = client.get("/dogs/not-a-uuid/profile")

    assert response.status_code == 422
```

The URL, the fields and the id are the worked example again — use what you chose
in *Addressing the view*.

### The position contract needs tests of its own

The route reports where the view has got to and honours a caller's
precondition (`SKILL.md` → *The position contract*). All of it is invisible
when broken — a route that forgets the header still answers a perfectly good 200
— so pin it, in the same module:

```python
@pytest.mark.usefixtures("prior_thing")
def test_snake_case({SliceName})_reports_its_position(
    client: TestClient,
    dcb_app: {ProjectName}App,
    path: str,
) -> None:
    """A caller that the view has reached gets the state and the position."""
    head = str(dcb_app.recorder.head())

    response = client.get(path, headers={POSITION_AT_LEAST_HEADER: head})

    assert response.status_code == 200
    assert response.headers[POSITION_HEADER] == head


@pytest.mark.usefixtures("prior_thing")
def test_snake_case({SliceName})_reports_too_early_when_behind(
    client: TestClient,
    dcb_app: {ProjectName}App,
    path: str,
) -> None:
    """A precondition the view has not met is answered with 425, not stale data."""
    head = dcb_app.recorder.head()

    response = client.get(path, headers={POSITION_AT_LEAST_HEADER: str(head + 1)})

    assert response.status_code == 425
    assert response.content == b""
    assert response.headers[POSITION_HEADER] == str(head)


def test_snake_case({SliceName})_checks_the_precondition_before_the_404(
    client: TestClient,
    path: str,
) -> None:
    """A caller waiting for an entity is told to come back, not that it is absent."""
    response = client.get(path, headers={POSITION_AT_LEAST_HEADER: "1"})

    assert response.status_code == 425
    assert POSITION_HEADER not in response.headers


@pytest.mark.usefixtures("prior_thing")
def test_snake_case({SliceName})_reports_its_position_on_a_404(
    client: TestClient,
    dcb_app: {ProjectName}App,
) -> None:
    """A poller can tell how far the view that lacks the entity has got."""
    response = client.get(f"/dogs/{uuid4()}/profile")

    assert response.status_code == 404
    assert response.headers[POSITION_HEADER] == str(dcb_app.recorder.head())
```

- **`POSITION_HEADER` is `X-Sequence-Position`, and `POSITION_AT_LEAST_HEADER` is
  `X-Sequence-Position-AtLeast`.**
- **The 425 tests are deterministic because the position has not been recorded.**
  Do not "improve" them by racing the processor into a real lag window — seeding
  and querying before it catches up passes only when the thread happens to lose.
- **Depend on `prior_thing` before asserting the header.** It appends *and* waits.
  A view that has processed nothing reports no position.
- **Compare with the store's head, never a literal.** Here the head is the seeded
  event. A test that also seeds an event outside the view's `topics` compares with
  the position it waited for instead.

A **collection** view has no 404. The tests above that expect one expect 200 with an
empty list instead.

### Integration-test notes

- **Seed raw `Tagged` events, never by driving another slice.** Appending the
  events alone, with no `cb`/`after`, is unconditional, so repeated seeds into
  one entity's tags all succeed.
- **Wait only for the position of an event in the view's `topics`.** `append()`
  returns the last event's position. The processor is never sent an event of
  another type, so the view never tracks it and the wait raises `TimeoutError`.
- **Each seeded fact is its own fixture, declared in the test's signature** —
  never a helper called from the test body. The fixture both appends *and*
  waits, so a test that names it has a settled view before its first line runs.
  Ids get their own fixtures so arrangement and URL share one value, and each
  fixture returns its `Decision` so the test asserts against what it arranged.
- **Tags must satisfy Selector tags ⊆ trigger tags.** The view keys its state by
  an id on the event body, but seed the tags the real emitting slice uses, so the
  history looks like a recorded one to the rest of the system.
- **The whole stack stays in memory here** — with nothing configured, the event
  store and the view are both POPO and the API runs the processor, so there is no
  database, no worker, no env vars, and no teardown beyond the `client` fixture.
  The route code exercised is identical to the Postgres deployment's, because it
  depends on the abstract `{SliceName}View`.
- **A guarded view needs two more tests**: a **401** with no `Authorization`
  header, and a **403** as the wrong actor — with the data seeded and the view
  settled, so the test proves the rule refused the read rather than that there
  was nothing to return. Assert `response.json()["detail"]` as well as the
  status. For an owner-scoped view, add a third in which the *other* subject
  reads their **own** account, gets 200, and sees none of this one's data:
  that separates "the view is scoped by id" from "the rule refuses cross-account
  reads". Headers come from the auth fixtures in
  `tests/integration/conftest.py`; the `client` fixture stays anonymous.

---

## Step 7 — Register the view and wire the router

A materialized view touches two entrypoints: `main.py` (router, registration,
and the view in the lifespan's state) and `worker.py` (registration). Both were
written at *First-time project setup* (`.build-kit/CLAUDE.md`), and other slices
have added lines to them since.

**Edit these files, never replace them.** Lines this slice adds are marked
`# ADD`; everything else is shown so you can see where they go, and should
already be there.

### `src/snake_case({ProjectName})/main.py`

```python
from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).projection import (  # ADD
    create_policy as create_snake_case({SliceName})_policy,
)
from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).routes import (  # ADD
    router as snake_case({SliceName})_router,
)
from snake_case({ProjectName}).health import router as health_router  # ADD: first processor only


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[dict]:
    """Run the application and this process's event processors."""
    with {ProjectName}App() as dcb_app:
        instrument_recorder(dcb_app)
        with Processors(dcb_app) as processors:
            # Each slice with a processor registers it here and in worker.py.
            snake_case({SliceName})_view = processors.add_view(  # ADD
                "snake_case({SliceName})",
                create_snake_case({SliceName})_policy,
            )
            yield {
                "dcb_app": dcb_app,
                "processors": processors,
                "snake_case({SliceName})_view": snake_case({SliceName})_view,  # ADD
            }


def create_app() -> FastAPI:
    """Build the FastAPI application, wiring in every slice's router."""
    configure_telemetry()
    app = FastAPI(lifespan=lifespan)
    instrument_app(app)
    install_problems(app)
    install_idempotency(app)
    app.add_middleware(MetadataMiddleware)
    # ... every earlier slice's `include_router` line, untouched ...
    app.include_router(snake_case({SliceName})_router)  # ADD
    app.include_router(health_router)  # ADD: first processor only; stays last
    return app
```

### `src/snake_case({ProjectName})/worker.py`

```python
from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).projection import (  # ADD
    create_policy as create_snake_case({SliceName})_policy,
)

# ... inside `main()`:
        with Processors(dcb_app, worker=True) as processors:
            # Each slice with a processor registers it here and in main.py.
            processors.add_view(  # ADD
                "snake_case({SliceName})",
                create_snake_case({SliceName})_policy,
            )
            while not stopped.is_set() and not processors.ended.wait(0.5):
                pass
```

- **Register in both, with the same call.** `Processors` starts the processor
  only where the view's backend puts it (*Choosing the view's backend*), so a
  view that is in memory today moves to the worker by environment alone. A slice
  registered in `main.py` only has a Postgres view that nothing updates in
  production, while every test stays green.
- **The registered name is the policy's `default_context_name`.** It names the
  processor in `/livez`, `/readyz`, the lag gauge and the logs.
- **The lifespan yields the view that `add_view` returns**, under its own key.
  `worker.py` drops it.
- **Neither entrypoint chooses the backend, builds a processor or closes a
  view.** `Processors` does the last two, and stops every processor before the
  application closes.
- **Append the `include_router` line; do not reorder the existing ones**, and
  keep `health_router` last. Starlette serves the first route whose pattern fully
  matches, so a path parameter registered ahead of a literal it can match
  silently swallows that literal's requests. If this view's path *could* be
  matched by an existing parameterised path, redesign the address rather than
  relying on the order (`.build-kit/CLAUDE.md` → *Never let a literal segment sit
  where a path parameter could match it*).

Once the router is included the route exists on the real app, so **regenerate the
spec and stage it with the slice** — the project's regeneration command is in
`.build-kit/CLAUDE.md` → *The OpenAPI spec is the source of truth*, and it
rewrites `docs/openapi.json` in place.

Confirm the diff adds exactly the paths you intended and changes nothing else — a
diff that *moves* an existing endpoint means this slice took a path another one
was already using. The first processor's diff also adds `/livez` and `/readyz`.

One benign exception: adding the **first** parameter to a previously
parameter-less operation makes FastAPI emit a `422` response for it that was
not there before. A view route picks up its first parameter from
`X-Sequence-Position-AtLeast` alone, so a collection view with no path or query
parameters gains a 422 the moment it adopts the position contract. That is
generated, correct, and not a collision — do not try to suppress it.

### The project's first processor adds the health routes

A processor with no health surface can die unobserved. If this slice registers
the project's **first** processor, add `src/snake_case({ProjectName})/health.py`,
its lag gauge and `tests/integration/test_health.py`, all three from
`.build-kit/CLAUDE.md` → *Supervising projections* → *The `/livez` and `/readyz`
routes*, and include its router **last** in `create_app()`. If an earlier slice
already did, leave them as they are.

---

## Key patterns

- **The view is a tracking recorder, not a slice.** State lives in a standalone
  recorder object (`POPO{SliceName}View` above); the policy changes it through
  ordinary methods (`add_entry`, `get_entries`), not `@event` handlers.
- **The backend is a deployment choice.** `POPOTrackingRecorder` (in-memory) and
  `PostgresTrackingRecorder` (durable) are the two options. Declare an abstract
  `{SliceName}View` and let the policy, route and tests depend only on that, so
  swapping backends touches one environment variable.
- **`create_policy()` resolves the recorder from the environment**, not from the
  import. `upper_snake_case({SliceName})_PERSISTENCE_MODULE` selects the factory
  for *this view*, and `_VIEW_CLASSES` maps it to the matching implementation;
  a module with none fails at startup with the variable to set.
- **The slice registers; `Processors` runs.** No slice builds, starts, stops or
  restarts a processor.
- **Entry and tracking are written atomically** — under `self._database_lock` for
  POPO, inside one `datastore.transaction(commit=True)` for Postgres. This is why
  `add_entry` takes the `TrackingInfo`.
- **A POPO method validates before it mutates**, so a rebuilt processor can
  deliver a failed event to the same view again.
- **The view is the stable identity; the processor is disposable.** The view is
  what the lifespan yields, what the route depends on, and what tests wait on.
- **Entity keying is application-level, not DCB-level.** A background
  subscription cannot scope itself to one entity, so the view keys its own
  state by an id carried on the event body.
- **In-memory testing, whatever the deployment backend.** The real app's lifespan
  per test (Step 6), or one policy over an empty view with no processor at all
  (Step 5). The suites never require a database.

---

## Files to create

```
docs/
    openapi.json                                          # REGENERATED, not hand-written
src/snake_case({ProjectName})/
    main.py                                               # EDITED — router, registration, the view in the lifespan state
    worker.py                                             # EDITED — registration
    health.py                                             # SHARED RUNTIME — /livez + /readyz; create ONLY with the project's first processor
src/snake_case({ProjectName})/shared/
    supervisor.py                                         # SHARED RUNTIME — verified in Step 0; Processors and supervise()
    api.py                                                # SHARED RUNTIME — verified in Step 0; ApiModel, the base of the response model
    telemetry.py                                          # SHARED RUNTIME — verified in Step 0; supplies `consumer_span`
    view.py                                               # SHARED RUNTIME — verified in Step 0; the position helpers routes.py imports
src/snake_case({ProjectName})/context/snake_case({Context})/
    events.py                                             # shared event Decisions (add new types here; do not remove existing ones)
src/snake_case({ProjectName})/context/snake_case({Context})/slice/
    __init__.py                                           # created by the context's first slice: header + one-line docstring
src/snake_case({ProjectName})/context/snake_case({Context})/slice/snake_case({SliceName})/
    __init__.py                                           # package marker
    projection.py                                         # View interface + POPO impl (+ Postgres impl only if deployed) + Policy + create_policy()
    routes.py                                             # FastAPI router reading the view from request.state
tests/acceptance/snake_case({Context})/snake_case({SliceName})/
    test_snake_case({SliceName}).py                       # policy-level tests (direct process_event calls, no processor)
tests/integration/
    test_health.py                                        # create ONLY with health.py
tests/integration/snake_case({Context})/
    test_snake_case({SliceName}).py                       # API-level tests (real create_app(), seed through dcb_app, wait on the view)
```
