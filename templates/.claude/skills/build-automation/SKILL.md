---
name: build-automation
description: Implements a pyeventsourcing automation slice (a DownstreamDcbPolicy that reacts to events by issuing a command, pytest tests) from a slice.json definition
---

# Build Automation Slice

> Before doing anything else, read the slice definition from `.build-kit/.slices/<contextSlug>/<sliceFolder>/slice.json`. This file is the **source of truth** for which trigger event drives the automation and what command it issues. Never invent fields not defined there.
>
> **These two path segments are lowercase slugs, not snake_case**, and they slug differently from each other. The `load-slice` skill writes them and owns the rules:
>
> - `<contextSlug>`: the context lowercased, spaces to hyphens, non-alphanumeric removed (`"My Ctx"` → `my-ctx`). Falls back to `default` when the slice has no context.
> - `<sliceFolder>`: the slice title lowercased with **all spaces removed** and any `slice:` prefix stripped (`"Ship Paid Orders"` → `shippaidorders`).
>
> So `ShipPaidOrders` in the `Ordering` context reads from `.build-kit/.slices/ordering/shippaidorders/slice.json`. Do **not** use the `snake_case(...)` form here; that convention applies to the generated Python paths below, not to this directory. If the path you derive is missing, list the context directory rather than guessing.

Project-wide conventions (tooling, pre-commit, test layout) live in `.build-kit/CLAUDE.md`. Consult it for anything not specific to building a slice.

---

## What an Automation Slice is

An automation reacts to an event by issuing a command. **One slice holds all of it:** the trigger events it subscribes to, whatever it reads to decide what to do, any call to an external system, and the command it issues with the results. The command lives in this slice's own package, next to the policy. No other slice builds it, and nothing passes it in.

The slice is a subclass of the library's `DownstreamDcbPolicy`. An `EventProcessor` subscribes to the event store after the position the automation has tracked, and hands each trigger to the policy:

```text
trigger event
    ▼
EventProcessor                   sets correlation_id and causation_id from the trigger
    │  process_event(envelope, tracking)            the library's, never overridden
    ▼
{SliceName}Policy.policy(envelope)                  this slice
    │  reads history, calls out, executes the command
    ▼
returns the command slice, or None
    ▼
app.save(slice_, tracking)       one append: the command's events and the position
```

**The command's events and the trigger's position are recorded together or not at all.** A trigger is never consumed without its command, and a command that landed is never issued again. So `policy()` only decides: it **returns** the executed slice and lets the library save it. It never calls `app.do()` or `app.save()` for a command, which would append the events apart from the position.

Delivery is **at least once**. When anything fails before that append, the same trigger is handled again, and whatever `policy()` did outside the event store, such as an external call, happens again.

---

## Step 0 — Verify the shared runtime

A slice is built *on* the shared runtime; it never carries a copy of it. Before reading the slice definition, confirm each of these exists under `src/snake_case({ProjectName})/`:

| Module | If missing |
|--------|------------|
| `__init__.py` | `.build-kit/CLAUDE.md` → *First-time project setup* |
| `context/__init__.py` | ditto: the import contracts name `context`, so it exists before the first context does |
| `shared/__init__.py` | ditto: the one import path for everything in `shared/` |
| `shared/api.py` | ditto: `shared/__init__.py` re-exports it, so nothing in `shared` imports without it |
| `shared/problem.py` | ditto: domain errors subclass its `DomainError` |
| `shared/idempotency.py` | ditto: the module and its tests are in `.build-kit/references/idempotency.md`; an automation uses nothing from it, but `shared/__init__.py` re-exports it |
| `shared/command.py` | ditto: an automation uses nothing from it, but `shared/__init__.py` re-exports it |
| `shared/metadata.py` | ditto: the module and its tests are in `.build-kit/references/metadata.md`; this slice type uses its `command_metadata()` |
| `shared/telemetry.py` | ditto: the module and its tests are in `.build-kit/references/telemetry.md`; this slice type uses `consumer_span` and `command_span` |
| `shared/application.py` | ditto: including the `do()` and `save()` overrides |
| `shared/view.py` | ditto: `shared/__init__.py` re-exports it, so nothing in `shared` imports without it |
| `shared/supervisor.py` | ditto: the module and its tests are in `.build-kit/references/supervisor.md`; `Processors` runs the automation |
| `main.py` | ditto: including `Processors` in the lifespan, `configure_telemetry()`, `instrument_app()`, `instrument_recorder()`, `install_problems()`, `install_idempotency()` and `add_middleware(MetadataMiddleware)` |
| `worker.py` | ditto: compose runs it and the import contracts name it |
| `health.py` | `.build-kit/CLAUDE.md` → *Supervising projections*; holds the `/livez` and `/readyz` routes. This slice type registers a processor, so the project's first one adds it in Step 5 |
| `shared/auth.py` | not used by this slice type, which serves no route; leave it alone if absent |

A missing module is an incomplete setup, not an opt-out. In particular, **do not skip a slice's instrumentation because `telemetry.py` is absent.** Create what is missing, run the test suites, and commit it on its own as a `chore:` **before** starting the slice: a slice commit may not touch `shared/`.

If everything is present, change nothing. Import from `snake_case({ProjectName}).shared`, never from a module inside it, and move on.

---

## Step 1 — Read the slice.json

From the slice definition, extract:

- **sliceName**: the automation's name
- **context**: the bounded context
- **processors[]**: the automation element. Its `dependencies` name what flows in (the trigger events, and any read model) and the **OUTBOUND `COMMAND`** it issues.
- **commands[]**: the command's data fields
- **events[]**: the events the command records. Look for a **failure event** among them, such as "Shipment Refused".
- **specifications[]**: test scenarios. If empty, still write the tests Step 6 lists.

> **Slice documentation**: the slice's own `description` (slice.json, top level: markdown with the general rules and information about the slice) states what the slice covers and which rules apply. Read it before building; its rules, defaults and constraints are requirements like the specifications (never override them, never invent beyond them), and an `## Implementation Guidelines` section in it is to be followed. Absent when the slice has none.

> **Business rules**: slice.json may carry a top-level `businessRules` (markdown): the slice's *general* business rules. They are context only: the GWT `specifications[]` are the concrete, stronger source, so derive behaviour and tests from the scenarios. Read the rules first to understand the intent; where a scenario contradicts a rule, follow the scenario and flag the gap in a code comment or with `npx @eventmodelers/cli info "<line>" --kind note` instead of silently resolving it. A rule no scenario illustrates is a gap too: note it, don't invent behaviour.

> **Chapter info**: if `chapters.json` exists in the context folder (next to `index.json`, the parent of the slice's folder), read it too. Take the entry whose `id` equals the slice's `chapterId`: its `description` (markdown on what the chapter covers) and, for the lane the slice's elements sit in (match their `lane` / `aggregate` to a lane `label`), that lane's `description`. They carry the same weight as the slice documentation (rules, defaults and constraints are requirements, an `## Implementation Guidelines` section is to be followed), and where they conflict with the slice's own `description`, the slice wins. Skip silently when the file, the entry or the descriptions are absent.

> **Comments & description**: each element carries a `comments: string[]` array (board comments) and a `description` field. Use them as implementation hints, and resolve consumed comments via `POST <BASE_URL>/api/org/<ORG_ID>/boards/<BOARD_ID>/nodes/<nodeId>/comments/<commentId>/resolve`. When `/connect` finds no credentials (as in a `run --local` build), skip resolving comments and don't ask for them.

### The trigger belongs to this context

The automation subscribes to events declared in its own context's `events.py`. Contexts are independent, so it **never imports another context's event classes**, and never reaches them by a topic string or a dynamic import either. A `TRANSLATION` slice whose trigger is an event of its own context, such as an external event that a webhook recorded, is built exactly like any other automation. If the board draws the trigger in *another* context, the automation needs a translation into this one first. How contexts communicate depends on the project, such as a webhook, a shared integration event or a message bus, so this skill does not build that crossing: use `/request-feedback` and ask.

### Placeholder grammar

Every placeholder in the templates below is **PascalCase**. There is only one form; derive it once and reuse it verbatim.

| Placeholder | Derived from | Example |
|-------------|--------------|---------|
| `{SliceName}` | `sliceName` in PascalCase | `ShipPaidOrders` |
| `{TriggerEventName}` | the inbound event that starts the automation | `OrderPaid` |
| `{CommandName}` | the OUTBOUND command | `ShipOrder` |
| `{EmittedEventName}` | the event the command records | `OrderShipped` |
| `{FailureEventName}` | **optional**: the failure event, only when the model defines one | `ShipmentRefused` |
| `{ErrorName}` | a reason the command is refused | `OrderAlreadyShipped` |
| `{Context}` | bounded context in PascalCase | `Ordering` |
| `{ProjectName}` | `project.name` in `pyproject.toml`, PascalCase | `MyProject` |

`{ProjectName}` is the one placeholder that does **not** come from the slice definition. Read it once from `[project] name` in `pyproject.toml`; `snake_case({ProjectName})` is the existing top-level package under `src/`, so confirm it there. Python module and package paths are the PascalCase name split on word boundaries, lowercased and joined with `_` (`ShipPaidOrders` → `ship_paid_orders`). There is no URL: an automation has no route.

---

## Step 2 — Declare the events

Add the events this slice records to `src/snake_case({ProjectName})/context/snake_case({Context})/events.py`, following the *Event pattern* in Step 2 of `build-state-change`. The trigger event is usually there already, from the slice that records it; add it if not. Do not remove existing ones.

**Read how the emitting slice tags the trigger**, and whether its events carry the ids you need. The command and the queries below find history by those tags.

---

## Step 3 — Create `slice.py`: the command

File: `src/snake_case({ProjectName})/context/snake_case({Context})/slice/snake_case({SliceName})/slice.py`

The command is a plain `CommandSlice`. **It takes no idempotency key**: the tracking position already keeps a trigger from being handled twice. It is this slice's own class even when another slice issues a command of the same name, because slices never import each other.

The worked example is `ShipPaidOrders`: substitute your entity (`order`, `order_id`), events and rules.

```python
from uuid import UUID  # noqa: TC003

from eventsourcing import Selector, event
from eventsourcing.pydantic import CommandSlice

from snake_case({ProjectName}).context.snake_case({Context}).events import (
    {EmittedEventName},
)
from snake_case({ProjectName}).shared import DomainError


class {ErrorName}(DomainError):  # noqa: N818
    """The order is already shipped."""

    problem_type = "order_already_shipped"
    title = "Order is already shipped"
    detail = "An order is shipped only once."


class {CommandName}Slice(CommandSlice):
    """
    Ship an order that has not been shipped.

    The order id comes from the trigger event, so there is none to verify.
    """

    def __init__(self, order_id: UUID) -> None:
        self.order_id = order_id
        self.shipped = False

    def consistency_boundary(self) -> list[Selector]:
        """Select what has happened to this order."""
        return [Selector(types=[{EmittedEventName}], tags=[f"order:{self.order_id}"])]

    @event({EmittedEventName})
    def _(self) -> None:
        self.shipped = True

    def execute(self) -> None:
        """Ship the order."""
        if self.shipped:
            raise {ErrorName}
        self.trigger_event(
            {EmittedEventName},
            [f"order:{self.order_id}"],
            order_id=self.order_id,
        )
```

- **Ids come from the trigger event.** The command can only use what the trigger carries, or what the automation reads with it (*Reading before acting*, Step 4).
- **The rules still matter.** Tracking stops one trigger from being handled twice, not two triggers for the same work, as when a sender records the same fact again. The command refuses the second.
- **One domain error per reason**, a `DomainError` subclass (`.build-kit/CLAUDE.md` → *Domain rejections*). No route answers it; the policy catches it.
- **`policy()` returns one slice**, so a trigger that calls for several events has one command record them all.
- The boundary rules of `build-state-change` apply, **selector tags ⊆ trigger tags** above all.

### A command that creates an entity

The policy mints the new id, as a route does (ADR025), and passes it in. **Select what makes a second entity wrong, by the trigger's ids.** A boundary over the new id alone can never refuse, so a second trigger would create a second entity. The worked example opens one loyalty account per customer:

```python
class {CommandName}Slice(CommandSlice):
    """Open a loyalty account for a customer who has none."""

    def __init__(self, account_id: UUID, customer_id: UUID) -> None:
        self.account_id = account_id
        self.customer_id = customer_id
        self.opened = False

    def consistency_boundary(self) -> list[Selector]:
        """Select the customer's account, if there is one."""
        return [
            Selector(
                types=[{EmittedEventName}],
                tags=[f"customer:{self.customer_id}"],
            ),
        ]

    @event({EmittedEventName})
    def _(self) -> None:
        self.opened = True

    def execute(self) -> None:
        """Open the account."""
        if self.opened:
            raise {ErrorName}
        self.trigger_event(
            {EmittedEventName},
            [f"loyalty-account:{self.account_id}", f"customer:{self.customer_id}"],
            account_id=self.account_id,
            customer_id=self.customer_id,
        )
```

A redelivered trigger mints another id, which is harmless because the first attempt recorded nothing. It is not harmless to an external system: key a call on the trigger's ids, never on the minted one.

---

## Step 4 — Create `projection.py`: the policy

File: `src/snake_case({ProjectName})/context/snake_case({Context})/slice/snake_case({SliceName})/projection.py`

```python
from typing import override

from eventsourcing import Tagged
from eventsourcing.pydantic import CommandSlice, Decision, DownstreamDcbPolicy
from eventsourcing.utils import get_topic

from snake_case({ProjectName}).context.snake_case({Context}).events import (
    {TriggerEventName},
)
from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).slice import (
    {CommandName}Slice,
)
from snake_case({ProjectName}).shared import (
    DomainError,
    {ProjectName}App,
    command_metadata,
    command_span,
    consumer_span,
)


class {SliceName}Policy(DownstreamDcbPolicy[Tagged[Decision]]):
    """Ship each order once it is paid."""

    application_class = {ProjectName}App
    default_context_name = "snake_case({SliceName})"
    topics = (get_topic({TriggerEventName}),)

    @override
    def policy(self, envelope: Tagged[Decision]) -> CommandSlice | None:
        """Issue the command for a trigger, for the processor to save."""
        with consumer_span(envelope, "snake_case({SliceName})"):
            match envelope.decision:
                case {TriggerEventName}(order_id=order_id):
                    slice_ = {CommandName}Slice(order_id)
                case _:
                    return None
            self.app.repository.advance(slice_)
            try:
                with command_metadata(), command_span(slice_):
                    slice_.execute()
            except DomainError:
                return None
            return slice_
```

> The templates omit the copyright header and module docstring for brevity. Every real file needs them (`.build-kit/CLAUDE.md` → *Pre-commit compliance rules*).

- **Export the class, and nothing to build it with.** `Processors` calls `{SliceName}Policy(app)` with an application it owns, afresh at every restart. Keep the constructor as inherited, and keep no state on the policy.
- **`application_class = {ProjectName}App`**: the inherited default is the library's plain `DcbApplication`, whose saves get no save span (ADR031). Do not build the policy with `construct()`, here or in tests: it reads the application's settings under the automation's name, and so gets an in-memory store in a deployment.
- **`topics`** lists every trigger event, and only triggers. The command's own events need no subscription. For several triggers, list each and add a `case`.
- **Keep `case _:`.** `policy()` returning `None` still advances the position.
- **Always `advance()` before `execute()`.** The save is conditional on the boundary after the position the slice last read. A slice that never read fails on any matching event at all.
- **`command_metadata()` stamps `created_at`.** The processor sets only `correlation_id` and `causation_id`, so without it the automation's events carry no `created_at` (ADR018). It goes outside `command_span`, which reads the `correlation_id` and puts the `traceparent` on the events as they are triggered.
- **`consumer_span` wraps the whole of `policy()`**, linked to the span that wrote the trigger. The processor saves after `policy()` returns, in the save span's own trace.
- **Copy no other metadata from the trigger**, least of all a principal: no caller authenticated this command, and `causation_id` leads to the event that names one.

### What `policy()` does with each outcome

| Outcome | `policy()` | Position |
|---------|------------|----------|
| The command succeeds | returns the slice | advances, in the same append as its events |
| A domain refusal | returns `None`, or a failure slice | advances |
| The trigger calls for nothing | returns `None` | advances |
| Anything else raises | lets it raise | does **not** advance |

**Anything else stops the processor, and that is the design** (ADR030). `supervise()` rebuilds it with backoff (ADR032), and the trigger is delivered again. A passing fault, such as a network error or an append that another writer got in ahead of, heals on a retry. One that repeats without progress is given up on after `MAX_FAILURES` attempts: the API then answers `/readyz` with 503, and the worker exits with status 1. Every later trigger waits until someone fixes it.

So **write no `except Exception`**, and no retry loop. Catch the domain's refusals and nothing wider. The kit has no dead-letter path for a trigger that always fails; [issue #2](https://github.com/Midnighter/build-kit-pyeventsourcing/issues/2) tracks one.

### A failure event

**Only when the model defines one.** The refusal is then recorded by a second command in `slice.py`:

```python
class Record{FailureEventName}Slice(CommandSlice):
    """Record that an order could not be shipped."""

    def __init__(self, order_id: UUID, reason: str) -> None:
        self.order_id = order_id
        self.reason = reason

    def consistency_boundary(self) -> list[Selector]:
        """Select the order's earlier failures."""
        return [Selector(types=[{FailureEventName}], tags=[f"order:{self.order_id}"])]

    def execute(self) -> None:
        """Record the failure."""
        self.trigger_event(
            {FailureEventName},
            [f"order:{self.order_id}"],
            order_id=self.order_id,
            reason=self.reason,
        )
```

Its boundary is an ordinary one. The policy advances it before it executes, so a second failure for the same order is appended after the first.

In `projection.py`, two commands now run the same way, so move that into a method. The `match` and everything after it in `policy()` become:

```python
            match envelope.decision:
                case {TriggerEventName}(order_id=order_id):
                    try:
                        return self._execute({CommandName}Slice(order_id))
                    except {ErrorName}:
                        return None  # Done already, as for a repeated trigger.
                    except DomainError as exc:
                        return self._execute(
                            Record{FailureEventName}Slice(order_id, exc.detail),
                        )
                case _:
                    return None

    def _execute(self, slice_: CommandSlice) -> CommandSlice:
        """Decide a command against its history."""
        self.app.repository.advance(slice_)
        with command_metadata(), command_span(slice_):
            slice_.execute()
        return slice_
```

Record only the refusals the model calls a failure. Catch one that means the work is already done first, by its own class, and return `None`.

### Reading before acting

When the trigger does not say enough, or only some triggers call for the command, read the history with a `QuerySlice` in `slice.py`:

```python
class OrderToShip(QuerySlice):
    """Where an order goes, and whether it is still wanted."""

    def __init__(self, order_id: UUID) -> None:
        self.order_id = order_id
        self.address: str | None = None
        self.cancelled = False

    def consistency_boundary(self) -> list[Selector]:
        """Select the order's placement and cancellation."""
        return [
            Selector(
                types=[OrderPlaced, OrderCancelled],
                tags=[f"order:{self.order_id}"],
            ),
        ]

    @event(OrderPlaced)
    def _(self, address: str) -> None:
        self.address = address

    @event(OrderCancelled)
    def _(self) -> None:
        self.cancelled = True
```

```python
                case {TriggerEventName}(order_id=order_id):
                    order = self.app.do(OrderToShip(order_id))
                    if order.address is None or order.cancelled:
                        return None
                    slice_ = {CommandName}Slice(order_id, order.address)
```

`app.do()` is right for a query, which appends nothing. The save does not check what the query read, so an event that must stop the command belongs in the **command's** boundary and rules too.

An automation runs only when a trigger is recorded. Nothing here runs on a timer.

### Calling an external system

The call is part of this slice: a method on the policy, made before the command, whose result the command records. The worked example books a courier, who may refuse:

```python
class CourierRefused(DomainError):  # noqa: N818
    """The courier will not take the order."""

    problem_type = "courier_refused"
    title = "Courier refused"
    detail = "The courier does not deliver there."
```

```python
                case {TriggerEventName}(order_id=order_id):
                    order = self.app.do(OrderToShip(order_id))
                    if order.address is None or order.cancelled:
                        return None
                    try:
                        reference = self.book_courier(
                            order.address,
                            idempotency_key=f"ship:{order_id}",
                        )
                    except CourierRefused as exc:
                        slice_ = Record{FailureEventName}Slice(order_id, exc.detail)
                    else:
                        slice_ = {CommandName}Slice(order_id, reference)

    # ... the rest of `policy()` as in the template above, and beside it:

    def book_courier(self, address: str, *, idempotency_key: str) -> str:
        """Book a pickup, and return the courier's reference."""
        raise NotImplementedError
```

- **The call must be idempotent.** Delivery is at least once: a crash or an error after the call and before the append repeats it. Send a key the system deduplicates on, made from what identifies the work: the entity's id when it happens once per entity, as here, and `envelope.event_id` when it happens once per trigger. If the system cannot deduplicate, say so in a comment and with `npx @eventmodelers/cli info "<line>" --kind note`.
- **Set a timeout on every request.** A call that hangs halts the automation without an error, so nothing alerts.
- **A refusal is a result; a fault is not.** Raise a `DomainError` for the system's "no", and catch exactly that. Without a failure event, return `None` for it. Let timeouts, connection errors and 5xx answers raise.
- **Check before calling, record after.** A rule that should prevent the call is checked in the query. Once the call has happened, the command records what happened rather than refusing it, except for a repeat.
- **Replace `NotImplementedError` with the real request.** If nothing says how to reach the system, leave it raising, and note it with `npx @eventmodelers/cli info`. **Never return a made-up success**, which records something that did not happen.
- **Read the system's address and credentials from the environment.** The integration suite runs the automation, so tests replace this method, and an unconfigured run must not reach the real system. A new client library is a dependency, and so a `chore:` commit of its own, as is a new variable in `compose.yaml`.

---

## Step 5 — Register the automation

Two entrypoints, with the **same call**. **Edit them, never replace them**: lines this slice adds are marked `# ADD`.

### `src/snake_case({ProjectName})/main.py`

```python
from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).projection import (  # ADD
    {SliceName}Policy,
)
from snake_case({ProjectName}).health import router as health_router  # ADD: first processor only


# ... inside `lifespan`:
        with Processors(dcb_app) as processors:
            # Each slice with a processor registers it here and in worker.py.
            processors.add_automation(  # ADD
                "snake_case({SliceName})",
                {SliceName}Policy,
            )
            yield {"dcb_app": dcb_app, "processors": processors}


# ... at the end of `create_app()`:
    app.include_router(health_router)  # ADD: first processor only; stays last
    return app
```

### `src/snake_case({ProjectName})/worker.py`

```python
from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).projection import (  # ADD
    {SliceName}Policy,
)

# ... inside `main()`:
        with Processors(dcb_app, worker=True) as processors:
            # Each slice with a processor registers it here and in main.py.
            processors.add_automation(  # ADD
                "snake_case({SliceName})",
                {SliceName}Policy,
            )
            while not stopped.is_set() and not processors.ended.wait(0.5):
                pass
```

- **`Processors` decides where it runs** (ADR028): in the worker over a durable event store, in the API over an in-memory one. It builds the policy and its processor over `processor_app()`, runs them under `supervise()`, and rebuilds them after an error. The slice does none of that. Registered in `main.py` only, the automation never runs in production while every test stays green.
- **The registered name is where the position is tracked**, and it is each automation's own. It is also the name in `/readyz`, the logs and the spans. **Renaming it starts over.**
- **A new automation handles every trigger already recorded**, from the start of the log. On a project that already has that history, ask whether the automation should act on it; the answer depends on the project. If only new triggers count, that is a rule the command or a query must enforce; ask rather than guess.
- **Run one copy**: do not scale the `worker` service. A second copy's append fails on `IntegrityError`, so no command is recorded twice, but both make any external call.
- **The project's first processor adds the health routes**: `src/snake_case({ProjectName})/health.py` and `tests/integration/test_health.py`, both from `.build-kit/CLAUDE.md` → *Supervising projections* → *The `/livez` and `/readyz` routes*, with the router included **last** in `create_app()`. If an earlier slice already did, leave them as they are. Then regenerate `docs/openapi.json` (*The OpenAPI spec is the source of truth*).

---

## Step 6 — Acceptance tests

File: `tests/acceptance/snake_case({Context})/snake_case({SliceName})/test_snake_case({SliceName}).py`

GWT cannot drive a policy (`.build-kit/CLAUDE.md` → *Testing DCB code*). Build it over a `{ProjectName}App()`, **append the trigger and its history to that application first**, and call `policy()` or `process_event` yourself: no `EventProcessor`, no background thread.

```python
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from eventsourcing import IntegrityError, Tagged, TrackingInfo
from eventsourcing.pydantic import Decision

from snake_case({ProjectName}).context.snake_case({Context}).events import (
    {EmittedEventName},
    {TriggerEventName},
)
from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).projection import (
    {SliceName}Policy,
)
from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).slice import (
    {CommandName}Slice,
)
from snake_case({ProjectName}).shared import {ProjectName}App

if TYPE_CHECKING:
    from collections.abc import Iterator

# The name the processor tracks under.
_NAME = {SliceName}Policy.default_context_name


class _Unrelated(Decision):
    """An event this automation does not react to."""


@pytest.fixture
def app() -> Iterator[{ProjectName}App]:
    """Provide an application over an empty store."""
    with {ProjectName}App() as app:
        yield app


@pytest.fixture
def policy(app: {ProjectName}App) -> {SliceName}Policy:
    """Provide the automation's policy."""
    return {SliceName}Policy(app)


@pytest.fixture
def order_id() -> UUID:
    """Provide the id of the order under test."""
    return uuid4()


@pytest.fixture
def trigger(app: {ProjectName}App, order_id: UUID) -> Tagged[Decision]:
    """Provide a recorded trigger."""
    envelope = Tagged(
        decision={TriggerEventName}(order_id=order_id),
        tags=[f"order:{order_id}"],
        metadata={"correlation_id": "corr-1"},
    )
    app.events.append([envelope])
    return envelope


@pytest.fixture
def shipped(app: {ProjectName}App, order_id: UUID) -> None:
    """Record that the order is already shipped."""
    decision = {EmittedEventName}(order_id=order_id)
    app.events.append([Tagged(decision=decision, tags=[f"order:{order_id}"])])


def test_snake_case({SliceName})_issues_the_command(
    policy: {SliceName}Policy,
    trigger: Tagged[Decision],
    order_id: UUID,
) -> None:
    """The returned slice holds the command's events."""
    slice_ = policy.policy(trigger)

    assert slice_ is not None
    (recorded,) = slice_.collect_triggered_events()
    assert recorded.decision == {EmittedEventName}(order_id=order_id)
    assert recorded.tags == [f"order:{order_id}"]
    assert recorded.metadata["created_at"]


def test_snake_case({SliceName})_records_the_events_and_the_position(
    app: {ProjectName}App,
    policy: {SliceName}Policy,
    trigger: Tagged[Decision],
    order_id: UUID,
) -> None:
    """Processing a trigger appends the events and tracks the position."""
    head = app.recorder.head()

    policy.process_event(trigger, TrackingInfo(_NAME, 1))

    (recorded,) = app.events.read(after=head)
    assert recorded.decision == {EmittedEventName}(order_id=order_id)
    assert app.recorder.max_tracked_position(_NAME) == 1


def test_snake_case({SliceName})_appends_events_and_position_together(
    app: {ProjectName}App,
    policy: {SliceName}Policy,
    trigger: Tagged[Decision],
) -> None:
    """A refused position takes the command's events with it."""
    app.recorder.insert_tracking_info(TrackingInfo(_NAME, 1))  # Already handled.
    head = app.recorder.head()

    with pytest.raises(IntegrityError):
        policy.process_event(trigger, TrackingInfo(_NAME, 1))

    assert app.recorder.head() == head


@pytest.mark.usefixtures("shipped")
def test_snake_case({SliceName})_records_nothing_for_a_shipped_order(
    app: {ProjectName}App,
    policy: {SliceName}Policy,
    trigger: Tagged[Decision],
) -> None:
    """A refusal advances the position and records no event."""
    head = app.recorder.head()

    policy.process_event(trigger, TrackingInfo(_NAME, 1))

    assert app.recorder.head() == head
    assert app.recorder.max_tracked_position(_NAME) == 1


def test_snake_case({SliceName})_ignores_other_events(
    app: {ProjectName}App,
    policy: {SliceName}Policy,
) -> None:
    """An event of another type only advances the position."""
    policy.process_event(
        Tagged(decision=_Unrelated(), tags=[]),
        TrackingInfo(_NAME, 1),
    )

    assert app.recorder.head() is None
    assert app.recorder.max_tracked_position(_NAME) == 1


def test_snake_case({SliceName})_stops_on_an_unexpected_error(
    app: {ProjectName}App,
    policy: {SliceName}Policy,
    trigger: Tagged[Decision],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The error escapes and the position stays, so the trigger comes again."""

    def fail(_: {CommandName}Slice) -> None:
        raise ConnectionError

    monkeypatch.setattr({CommandName}Slice, "execute", fail)
    head = app.recorder.head()

    with pytest.raises(ConnectionError):
        policy.process_event(trigger, TrackingInfo(_NAME, 1))

    assert app.recorder.head() == head
    assert app.recorder.max_tracked_position(_NAME) is None
```

Besides these:

- **One test for each specification.** A scenario about the command's rules may also use GWT on the command slice: `given(*history).when({CommandName}Slice(order_id)).then(expected)`.
- **A failure event**: the refusal records it and advances the position, and a second trigger records a second one.
- **A creating command**: a second trigger for the same work creates nothing.
- **A query**: each case that returns `None`.
- **An external call**: replace the method with `monkeypatch.setattr({SliceName}Policy, "book_courier", fake)`, in every test that reaches it. Assert what the command records from the result, the refusal, and that a trigger handled again after an error sends the **same key**. The unexpected error is then one the call raises.

**`process_event` alone sets no `correlation_id` from the trigger and no `causation_id`**; the processor does. Prove propagation in Step 7.

---

## Step 7 — Integration tests

File: `tests/integration/snake_case({Context})/test_snake_case({SliceName}).py`

These run the automation as the application does. The shared `client` fixture runs the lifespan, which starts the processor over the in-memory store. Seed raw `Tagged` events through `dcb_app`, and **wait on the event store's recorder** under the registered name. The command's events land in the same append as that position, so they are there once the wait returns.

```python
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from eventsourcing import Tagged

from snake_case({ProjectName}).context.snake_case({Context}).events import (
    {EmittedEventName},
    {TriggerEventName},
)

if TYPE_CHECKING:
    from eventsourcing.pydantic import Decision

    from snake_case({ProjectName}).shared import {ProjectName}App

# The name registered in main.py and worker.py.
_NAME = "snake_case({SliceName})"


@pytest.fixture
def order_id() -> UUID:
    """Provide the id of the order under test."""
    return uuid4()


@pytest.fixture
def trigger(dcb_app: {ProjectName}App, order_id: UUID) -> Tagged[Decision]:
    """Seed the trigger, and wait for the automation to handle it."""
    envelope = Tagged(
        decision={TriggerEventName}(order_id=order_id),
        tags=[f"order:{order_id}"],
        metadata={"correlation_id": "corr-1", "principal_id": "someone"},
    )
    position = dcb_app.events.append([envelope])
    dcb_app.recorder.wait_for_tracked_position(_NAME, position, timeout=5)
    return envelope


def test_snake_case({SliceName})_reacts_to_the_trigger(
    dcb_app: {ProjectName}App,
    trigger: Tagged[Decision],
    order_id: UUID,
) -> None:
    """The command's event follows from the trigger."""
    _, recorded = dcb_app.events.read()

    assert recorded.decision == {EmittedEventName}(order_id=order_id)
    assert recorded.metadata["causation_id"] == str(trigger.event_id)
    assert recorded.metadata["correlation_id"] == "corr-1"
    assert recorded.metadata["created_at"]
    assert "principal_id" not in recorded.metadata
```

- **Wait only for the position of a trigger.** The processor is never sent an event outside `topics`, so waiting for one raises `TimeoutError`.
- **A wait that times out usually means the processor stopped.** Read the captured log for its error.
- **Seed through `dcb_app`, never by driving another slice.** If the trigger has a route of its own, add one test that calls it and waits for the position in its response header, which proves the two slices meet.
- **Never write into a running processor's view from the test thread.** For an automation that is its position: never call `insert_tracking_info` or `process_event` under its name while the lifespan runs.
- **Two entities are handled independently.** Seed a second trigger and assert that each got its own command; GWT cannot show that.
- **Run the whole integration suite.** The automation now runs in every integration test, so another slice's test that records this trigger and counts all events can see this one's too. Fix such a test in a commit of its own.

---

## Files to create

```
docs/
    openapi.json                                          # REGENERATED, only with the project's first processor
src/snake_case({ProjectName})/
    main.py                                               # EDITED: registration
    worker.py                                             # EDITED: registration
    health.py                                             # SHARED RUNTIME: /livez + /readyz; create ONLY with the project's first processor
src/snake_case({ProjectName})/context/snake_case({Context})/
    events.py                                             # shared event Decisions (add new types; do not remove existing ones)
src/snake_case({ProjectName})/context/snake_case({Context})/slice/
    __init__.py                                           # created by the context's first slice: header + one-line docstring
src/snake_case({ProjectName})/context/snake_case({Context})/slice/snake_case({SliceName})/
    __init__.py                                           # package marker
    slice.py                                              # the command, its errors, any failure command and query
    projection.py                                         # the policy, and any external call
tests/acceptance/snake_case({Context})/snake_case({SliceName})/
    test_snake_case({SliceName}).py                       # the policy, called directly
tests/integration/
    test_health.py                                        # create ONLY with health.py
tests/integration/snake_case({Context})/
    test_snake_case({SliceName}).py                       # real create_app(), seeded events, wait on the recorder
```

No `routes.py`. No `__init__.py` under `tests/`.

---

## Checklist

- [ ] Step 0 ran, and anything it created was committed as a `chore:` before the slice
- [ ] The command slice is in this slice's package, a plain `CommandSlice` with no idempotency key
- [ ] The trigger is an event of this slice's own context
- [ ] `policy()` returns the executed slice or `None`, and never calls `do()` or `save()` for a command
- [ ] Every command slice is advanced before it executes
- [ ] `execute()` runs inside `command_metadata()` and `command_span`, and `consumer_span` wraps `policy()`
- [ ] `application_class = {ProjectName}App`
- [ ] Only domain refusals are caught
- [ ] A creating command's boundary selects by the trigger's ids, and `policy()` mints the new id
- [ ] An external call is idempotent, has a timeout, and never fakes success
- [ ] `add_automation` is in **both** `main.py` and `worker.py`, under this automation's own name
- [ ] The first processor also added `health.py`, its router last, and `test_health.py`
- [ ] Acceptance tests show the events and the position landing in one append, and an unexpected error leaving the position unwritten
- [ ] Integration tests wait on `dcb_app.recorder`, and assert `causation_id == str(trigger.event_id)`
