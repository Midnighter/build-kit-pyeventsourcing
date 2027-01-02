---
name: build-state-change
description: Implements a pyeventsourcing state-change slice (Slice, FastAPI route, pytest tests) from a slice.json definition
---

# Build State Change Slice

> Before doing anything else, read the slice definition from `.build-kit/.slices/<contextSlug>/<sliceFolder>/slice.json`. This file is the **source of truth** for all fields, events, and metadata. Never invent fields not defined there.
>
> **These two path segments are lowercase slugs, not snake_case**, and they slug differently from each other — they are written by the `load-slice` skill, which owns the rules:
>
> - `<contextSlug>` — the context lowercased, spaces to hyphens, non-alphanumeric removed (`"My Ctx"` → `my-ctx`). Falls back to `default` when the slice has no context.
> - `<sliceFolder>` — the slice title lowercased with **all spaces removed** and any `slice:` prefix stripped (`"Admin Cancel License"` → `admincancellicense`).
>
> So `AdminCancelLicense` in the `Backoffice` context reads from `.build-kit/.slices/backoffice/admincancellicense/slice.json`. Do **not** use the `snake_case(...)` form here — that convention applies to the generated Python paths below, not to this directory. If the path you derive is missing, list the context directory rather than guessing.

Project-wide conventions (tooling, pre-commit, test layout) live in `.build-kit/CLAUDE.md`. Consult it for anything not specific to building a slice.

---

## What a State Change Slice is

A state-change slice processes a command using event sourcing. It:
1. Loads the current DCB projection state by replaying the events selected by the slice's consistency boundary
2. Validates the command against that state
3. Emits new events if valid, raises if not

The slice subclasses `IdempotentSlice` from `snake_case({ProjectName}).shared`, which is the library's `eventsourcing.pydantic.CommandSlice` plus the idempotency key that makes a retry safe (`.build-kit/CLAUDE.md` → *Idempotency*). It runs on **the project's one central application**, `{ProjectName}App` in `src/snake_case({ProjectName})/shared/application.py`, through `run_command()`. A slice never defines an application of its own — see **Key patterns**.

---

## Step 0 — Verify the shared runtime

A slice is built *on* the shared runtime; it never carries a copy of it. Before reading the slice definition, confirm each of these exists under `src/snake_case({ProjectName})/`:

| Module | If missing |
|--------|------------|
| `__init__.py` | `.build-kit/CLAUDE.md` → *First-time project setup* |
| `context/__init__.py` | ditto — the import contracts name `context`, so it exists before the first context does |
| `shared/__init__.py` | ditto — the one import path for everything in `shared/` |
| `shared/api.py` | ditto — every request and response model subclasses its `ApiModel` |
| `shared/problem.py` | ditto — domain errors subclass its `DomainError` |
| `shared/idempotency.py` | ditto — the module and its tests are in `.build-kit/references/idempotency.md`; this slice type subclasses its `IdempotentSlice` |
| `shared/command.py` | ditto — the route's `run_command()`, `command_response()` and response declarations |
| `shared/metadata.py` | ditto — the module and its tests are in `.build-kit/references/metadata.md` |
| `shared/telemetry.py` | ditto — the module and its tests are in `.build-kit/references/telemetry.md` |
| `shared/application.py` | ditto — including the `do()` override and the `command_metadata()` / `command_span` inside it |
| `shared/view.py` | ditto — `shared/__init__.py` re-exports it, so nothing in `shared` imports without it |
| `shared/supervisor.py` | ditto — the module and its tests are in `.build-kit/references/supervisor.md` |
| `main.py` | ditto — including `configure_telemetry()`, `instrument_app()`, `instrument_recorder()`, `install_problems()`, `install_idempotency()` and `add_middleware(MetadataMiddleware)` |
| `worker.py` | ditto — compose runs it and the import contracts name it |
| `health.py` | not used by this slice type; leave it alone if absent |
| `shared/auth.py` | `.build-kit/CLAUDE.md` → *Authentication and authorisation*; needed once this slice's screen names an actor — **its absence is invisible**, since an unguarded route answers 201 to anyone |

A missing module is an incomplete setup, not an opt-out — in particular, **do not skip a slice's instrumentation because `telemetry.py` is absent.** Create what is missing, run the test suites, and commit it on its own as a `chore:` **before** starting the slice: a slice commit may not touch `shared/`, and a shared-runtime module folded into a `feat:` commit is unreviewable.

If everything is present, change nothing. Import from `snake_case({ProjectName}).shared`, never from a module inside it, and move on.

---

## Step 1 — Read the slice.json

From the slice definition, extract:
- **sliceName** — the slice title (becomes the slice class name and the route handler name)
- **context** — the bounded context (used to find `src/snake_case({ProjectName})/context/snake_case({Context})/events.py`)
- **commands[]** — list of commands with their data fields
- **events[]** — list of events emitted by each command
- **specifications[]** — test scenarios. If empty, still write the tests Step 5 lists, among them a happy path and an invariant violation (e.g. "already cancelled").

> **Slice documentation**: the slice's own `description` (slice.json, top level — markdown with the general rules and information about the slice) states what the slice covers and which rules apply. Read it before building; its rules, defaults and constraints are requirements like the specifications (never override them, never invent beyond them), and an `## Implementation Guidelines` section in it is to be followed. Absent when the slice has none.

> **Business rules**: slice.json may carry a top-level `businessRules` (markdown) — the slice's *general* business rules. They are context only: the GWT `specifications[]` are the concrete, stronger source, so derive behaviour and tests from the scenarios. Read the rules first to understand the intent; where a scenario contradicts a rule, follow the scenario and flag the gap in a code comment or with `npx @eventmodelers/cli info "<line>" --kind note` instead of silently resolving it. A rule no scenario illustrates is a gap too: note it, don't invent behaviour.

> **Chapter info**: if `chapters.json` exists in the context folder (next to `index.json`, the parent of the slice's folder), read it too. Take the entry whose `id` equals the slice's `chapterId`: its `description` (markdown on what the chapter covers) and, for the lane the slice's elements sit in (match their `lane` / `aggregate` to a lane `label`), that lane's `description`. They carry the same weight as the slice documentation — rules, defaults and constraints are requirements, an `## Implementation Guidelines` section is to be followed — and where they conflict with the slice's own `description`, the slice wins. Skip silently when the file, the entry or the descriptions are absent.

> **Comments & description**: each element carries a `comments: string[]` array (board comments) and a `description` field — use them as implementation hints, and resolve consumed comments via `POST <BASE_URL>/api/org/<ORG_ID>/boards/<BOARD_ID>/nodes/<nodeId>/comments/<commentId>/resolve`. When `/connect` finds no credentials (as in a `run --local` build), skip resolving comments and don't ask for them.

### Placeholder grammar

Every placeholder in the templates below is **PascalCase**. There is only one form; derive it once from `sliceName` and reuse it verbatim.

| Placeholder | Derived from | Example |
|-------------|--------------|---------|
| `{SliceName}` | `sliceName` in PascalCase | `AdminCancelLicense` |
| `{EventName}` | event type in PascalCase | `LicenceCancelled` |
| `{CreatedEventName}` | the event type that the entity's creating command records | `LicenceIssued` |
| `{ErrorName}` | a reason the command is refused, in PascalCase | `LicenceAlreadyCancelled` |
| `{Context}` | bounded context in PascalCase | `Backoffice` |
| `{ProjectName}` | `project.name` in `pyproject.toml`, PascalCase | `MyProject` |

`{ProjectName}` is the one placeholder that does **not** come from the slice definition — read it once from `[project] name` in `pyproject.toml`. It is already fixed for the whole repository, so `snake_case({ProjectName})` is simply the existing top-level package under `src/`; confirm it there rather than deriving a name that does not exist on disk.

Filesystem paths, Python module names, and method names are **derived from the PascalCase placeholder at code-generation time**, not carried as separate placeholders:

- Python module / package path → lowercase PascalCase split on word boundaries, joined with `_` (e.g. `AdminCancelLicense` → `admin_cancel_license`).
- Route handler name → same as the Python module (snake_case).

Apply these transforms mechanically; do not introduce new placeholder tokens.

**The URL is not on this list.** It is not derived from `{SliceName}` at all — a slice name is a build artefact, and publishing it as the address frames the command as data editing. The path comes from the slice's consistency boundary and its business intention; Step 4 below works it out, and the rule lives in `.build-kit/CLAUDE.md` → *API addressing*.

---

## Step 2 — Ensure the shared events module exists

Each context has one `src/snake_case({ProjectName})/context/snake_case({Context})/events.py` module holding every domain event for that context — events are shared across slices in the same context.

File location: `src/snake_case({ProjectName})/context/snake_case({Context})/events.py`.

### Event pattern

```python
from uuid import UUID  # noqa: TC003

from eventsourcing.pydantic import Decision


class {EventName}(Decision):
    """{one-line description of what this event means}."""

    licence_id: UUID  # An id this backend minted.
    reason: str
    # data fields from slice.json — use snake_case even if slice.json uses camelCase.
    # No aliases: an event is stored data, not the public API.
```

> The template omits the copyright header and module docstring for brevity. Every real file needs them — commit the result and let pre-commit surface anything you missed (see `.build-kit/CLAUDE.md`).

Add each new event type to this module. Do NOT remove existing ones.

---

## Step 3 — Create `slice.py`

File: `src/snake_case({ProjectName})/context/snake_case({Context})/slice/snake_case({SliceName})/slice.py`

### Which command is this?

The templates in Steps 3–6 are for a command on an existing entity, which needs no other file. For either of the others, also read its reference, **in full before writing code**: it replaces the templates that differ, and everything else here still applies.

| The slice | Read |
|-----------|------|
| A command that creates its own entity | `references/creating.md` |
| A webhook ingress (Step 4 → *Choose the address first* says when a slice is one) | `references/webhook.md` |

### Choose the consistency boundary first

Before you write the slice, decide which **entity** its invariant guards. The boundary is what the slice reads, and what the append is conditional on. Within one `Selector`, `types` are ORed and `tags` are ANDed: an event matches when it has one of the types and carries **all** of the tags. Several selectors are ORed. A selector with no tags reads every event of its types, everywhere — a global boundary, which is almost never what you want.

Pick the tag values from the command arguments, or from the id the route mints — never invent them, never derive them from wall-clock time:

| Invariant scope | Selector tags |
|-----------------|---------------|
| "This user can't do X twice" | `[f"user:{user_id}"]` |
| "This licence can't be cancelled twice" | `[f"licence:{licence_id}"]` |
| "At most N members per organisation" | `[f"orga:{orga_id}"]` |
| Facts about two entities (rare) | one selector for each: `[f"student:{student_id}"]` and `[f"course:{course_id}"]` |
| **Truly global** (a system-wide invariant, e.g. singleton config) | none — select by `types` only, and justify it in the docstring |

The same tags must be attached at **emission time** via `trigger_event(..., tags=...)` — see the **Selector tags ⊆ trigger tags** rule in `.build-kit/CLAUDE.md`. Get this wrong and the invariant silently breaks.

### Verify the ids the client sends

An id the client names may be wrong, and a command that does not look records events for an entity that never existed. Ask what an unknown id would break, then pick the check that fits. This is guidance to apply with judgement, not a fixed rule: **usually the command's own read returning at least one event for the id is enough.**

| Situation | Check |
|-----------|-------|
| The rule already reads an event that every known id has, often the creating command's | Nothing to add to the boundary: a handler notes the id, and `execute()` raises `NotFoundError` from `eventsourcing` otherwise |
| The rule's own events can be absent for a known id, as on a first subscription | Add the creating command's event to the boundary |
| The command names several ids | One check per id, each with its own flag: events found for one id say nothing about another |
| The id comes from outside this backend, such as a webhook sender's, or is harmless when unknown | No check |
| The id is new, because this command creates the entity | No check: the route mints it |

**State the choice in the slice's docstring**, and test each refusal. The key's selector also brings in events that this key recorded for *other* entities, so a handler that notes an id compares the event's id with the command's.

### Reject with a domain error

Each reason the command is refused is one `DomainError` subclass, in `slice.py` next to the slice (`.build-kit/CLAUDE.md` → *Domain rejections*). You choose its `problem_type`; clients branch on it, so it does not change once published. Never raise `ValueError` for a rejection.

### Full structure

The template is a command on an existing entity, and the *worked example* is `AdminCancelLicence`: substitute your entity (`licence`, `licence_id`), your request fields (`reason`), your events and your rules. `{EventName}` is the event this command records, `{CreatedEventName}` the one the entity's creating command records, and `{ErrorName}` a rejection.

```python
from uuid import UUID  # noqa: TC003

from eventsourcing import NotFoundError, Selector, event

from snake_case({ProjectName}).context.snake_case({Context}).events import (
    {EventName},
    {CreatedEventName},
)
from snake_case({ProjectName}).shared import (
    DomainError,
    IdempotencyKeyReused,
    IdempotentSlice,
)


class {ErrorName}(DomainError):  # noqa: N818
    """The licence is already cancelled."""

    problem_type = "licence_already_cancelled"
    title = "Licence is already cancelled"
    detail = "A licence can be cancelled only once."


class {SliceName}Slice(IdempotentSlice):
    """
    Cancel a licence that has not been cancelled.

    The licence id is known when the event that issued the licence carries it.
    """

    def __init__(self, licence_id: UUID, reason: str, idempotency_key: UUID) -> None:
        # Command arguments live on self: `do()` calls `execute()` with none.
        super().__init__(idempotency_key)
        self.licence_id = licence_id
        self.reason = reason
        self.known = False
        self.cancelled = False
        self.earlier: tuple[UUID, str] | None = None

    def consistency_boundary(self) -> list[Selector]:
        """Select the licence and whatever this key recorded."""
        return [
            Selector(
                types=[{CreatedEventName}, {EventName}],
                tags=[f"licence:{self.licence_id}"],
            ),
            *self.key_selectors(),
        ]

    @event({CreatedEventName})
    def _(self, licence_id: UUID) -> None:
        # The key's selector also brings in events of other licences.
        if licence_id == self.licence_id:
            self.known = True

    @event({EventName})
    def _(self, licence_id: UUID, reason: str) -> None:
        self.cancelled = True
        if self.recorded_under_key():
            self.earlier = (licence_id, reason)

    def execute(self) -> None:
        """Replay a retry, and otherwise cancel the licence."""
        if self.earlier is not None:
            if self.earlier != (self.licence_id, self.reason):
                raise IdempotencyKeyReused
            self.replay()
            return
        if not self.known:
            raise NotFoundError
        if self.cancelled:
            raise {ErrorName}
        self.trigger_event(
            {EventName},
            [f"licence:{self.licence_id}", *self.key_tags()],
            licence_id=self.licence_id,
            reason=self.reason,
        )
```

Notes on the template:

- **`slice.py` holds the slice and its domain errors, nothing else.** Do not add a `DcbApplication` subclass here or anywhere in the slice package — the project has exactly one application (Step 4).
- **The key is a constructor argument, and it is in three places**: `super().__init__(idempotency_key)`, `*self.key_selectors()` in the boundary and `*self.key_tags()` on every event recorded.
- **`execute()` checks for a replay before any domain rule**, because the rule that let the original through often refuses it now. Compare every request field the earlier event records, the entity's id included. A command that can record more than one event type notes `recorded_under_key()` in each of their handlers.
- `trigger_event`'s second argument is the tag sequence. It is positional-only, so it comes before the keyword event fields.
- An `@event` handler receives only the fields it declares. Import the types it annotates at runtime, as the template does with `UUID`: the library reads the handler's signature.
- `Selector(types=self.event_types, tags=[...])` names every type this class has a handler for. It is optional, and fits only a boundary whose one entity selector covers them all.
- Import `Selector` from `eventsourcing`, as above; `eventsourcing.pydantic` does not export it.

### State complexity guide

| Scenario | Decision attributes |
|----------|---------------------|
| Every command | `self.earlier = None`: what the key recorded |
| A known-id check | `self.known = False`, one per id |
| Only once per entity | `self.cancelled = False` |
| Count validation (per entity) | `self.items = 0`, and the limit as a module constant |
| Uniqueness across all entities (rare) | `self.taken: set[str] = set()` |

For the common per-entity case, tag scoping does the heavy lifting: a `bool` on `self` is enough because the replayed events are already filtered to that entity.

---

## Step 4 — Create `routes.py`

File: `src/snake_case({ProjectName})/context/snake_case({Context})/slice/snake_case({SliceName})/routes.py`

### Choose the address first

The URL names the **business intention** in the domain's own words, not the slice. Every command path has the shape `POST /{entities}[/{entityId}]/{action}` — entity collection, the id when the entity already exists, and an active verb last. Work it out before writing the module; the full rule and its table live in `.build-kit/CLAUDE.md` → *API addressing*. In short:

1. **Take the entity from the boundary's tag** — the decision you already made in Step 3. `tags=[f"licence:{licence_id}"]` gives `/licences/{licenceId}`. Pluralise the tag kind and kebab-case it. A path whose entity disagrees with the boundary tag is a bug.
2. **Keep the command's verb, drop the noun the path already carries, add the object if there is one.** `AdminCancelLicence` under `/licences/{licenceId}/` → `cancel`; `ChangeCourseCapacity` under `/courses/{courseId}/` → `change-capacity`; `SubscribeStudent` under `/students/{studentId}/` → `subscribe-to-course`. Imperative verb — never a gerund (`cancelling`) and never a noun-phrase resource (`cancellation-requests`). Keep a qualifier that disambiguates: `admin-cancel` when a `CustomerCancelLicence` also exists.
3. **Commands that create their own entity** have no id to nest under: `references/creating.md` has their address. A genuinely global boundary (`tags=[]`) takes the shape `POST /{entities}/{action}`, using the command's subject as the collection.

```
AdminCancelLicence + tags=[f"licence:{licence_id}"]
    -> POST /licences/{licenceId}/cancel
```

**Before applying any of the above, check whether this slice is a webhook ingress — it takes a different shape entirely.** It is one whenever the slice exists to record something an *external* system has already done, which on the board looks like an external event feeding an automation, with the domain's real command downstream of that automation rather than on this route. Read the board, not the slice name — an `ExternalRegisterX` slice reads like a command while the element crossing the wire is the event `X Registered`. If that is the shape, its path, tag, status, ids, key and request model are in `references/webhook.md`: read it in full before writing code.

4. **Check the path is free.** `grep` it in `docs/openapi.json` — the committed spec is the source of truth for what already exists (`.build-kit/CLAUDE.md` → *The OpenAPI spec is the source of truth*). A collision means a different action verb, or a mis-identified entity. Also check that your path's parameters cannot **shadow** an existing literal path (`/courses/{courseId}` would swallow `/courses/catalogue`) — the spec shows both happily, so this one is yours to catch. On the very first slice the file does not exist yet; that is expected.
5. **Tag the router with the entity, not the slice** — `tags=["licences"]`, the same pluralised kebab-case kind you took from the boundary's tag in step 1. That is what groups this command with every other endpoint over the same entity in `/docs`; a per-slice tag renders a flat list of one-endpoint sections. A webhook ingress is the exception: `references/webhook.md`. Reuse the exact spelling an existing slice already uses for that entity — `grep '"tags"' docs/openapi.json` — or the two render as separate groups. The slice name is carried by `operation_id`, never by the tag.

### Then choose the actor rule

The slice's **screen** element names the lane that may issue this command. Read it off
`slice.json` and decide the rule before writing the route; a command left open to anyone is
a defect the happy-path tests cannot see.

- **The project has `src/snake_case({ProjectName})/shared/auth.py`** — pick the `require_*`
  dependency matching the screen's lane. If the lane is new, add its dependency to
  `shared/auth.py` and re-export it from `shared/__init__.py` in a `chore:` commit before the
  slice, because a slice commit may not touch `shared/`. Never write the check in the route
  body.
- **The project has no `auth.py` and this slice's screen names an actor** — create it now,
  before the route, and commit it as a `chore:` exactly like any other missing piece of the
  shared runtime. `.build-kit/CLAUDE.md` → *Authentication and authorisation* has the shape
  and the traps.
- **The board draws no actor for this slice** — leave the route open, and say so in the
  route's docstring. Silence should not be the same as an oversight.

### Full structure

```python
from typing import Annotated
from uuid import UUID  # noqa: TC003

from eventsourcing import NotFoundError
from fastapi import APIRouter, Depends, HTTPException, Path, Response, status

from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).slice import (
    {SliceName}Slice,
    {ErrorName},
)
from snake_case({ProjectName}).shared import (
    COMMAND_RESPONSES,
    ApiModel,
    CommandConflictError,
    IdempotencyKey,
    {ProjectName}App,
    command_response,
    get_application,
    require_licence_manager,  # the slice's actor rule
    run_command,
)

router = APIRouter(tags=["licences"])  # the entity, pluralised — see step 5 above


class {SliceName}Request(ApiModel):
    """Request body for the {SliceName} command."""

    # The licence id is NOT a field here — it is the path parameter below.
    reason: str


# The router tag above, and the path, the id parameter, the 404 and the fields,
# are the *worked example* (`AdminCancelLicence` over
# `tags=[f"licence:{licence_id}"]`), not placeholder tokens — substitute the
# entity and action you settled on above.
@router.post(
    "/licences/{licenceId}/cancel",
    # Omit this line only if the board draws no actor for this slice.
    dependencies=[Depends(require_licence_manager)],
    status_code=status.HTTP_201_CREATED,
    response_class=Response,  # No body, so the spec declares none.
    responses={
        **COMMAND_RESPONSES,
        status.HTTP_404_NOT_FOUND: {"description": "No such licence."},
        status.HTTP_409_CONFLICT: {
            **COMMAND_RESPONSES[status.HTTP_409_CONFLICT],
            "description": (
                f"{{ErrorName}.problem_type} or "
                f"{CommandConflictError.problem_type}"
            ),
        },
    },
    operation_id="snake_case({SliceName})",
)
async def snake_case({SliceName})(
    licence_id: Annotated[UUID, Path(alias="licenceId")],
    body: {SliceName}Request,
    key: IdempotencyKey,
    app: Annotated[{ProjectName}App, Depends(get_application)],
) -> Response:
    """{One-line description of the endpoint}."""
    try:
        recorded, slice_ = run_command(
            app,
            lambda: {SliceName}Slice(
                licence_id=licence_id,
                idempotency_key=key,
                **body.model_dump(),
            ),
        )
    except NotFoundError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND) from exc
    return command_response(recorded, slice_)
```

A command with no field besides the path id takes no request model and no `body` parameter.

A command that creates its own entity, and a webhook, each replace this route template: `references/creating.md` or `references/webhook.md`. The notes below apply to all three.

Notes on the templates:

- **A slice must never define its own application, nor its own dependency factory.** `get_application` is the single dependency; it reads the process-wide `{ProjectName}App` off `request.state` (Step 7 and `.build-kit/CLAUDE.md`).
- **The router carries no `prefix`; the full path goes on the decorator.** One greppable path string per slice, no path parameter hidden in a prefix, and no trailing-slash wart. The slice name lives on in `operation_id=`, which is what links the endpoint back to the slice in the generated spec; `tags=` groups the endpoint by entity instead, and is deliberately shared with other slices.
- **The entity id is a path parameter and must not also be a body field**, and one this backend minted is typed `UUID`, so a malformed one answers 422 before the slice runs. It reaches the slice as an explicit keyword argument next to `**body.model_dump()`. Only a webhook keeps ids in the body.
- **The API is camelCase, the code is not** (`.build-kit/CLAUDE.md` → *API names*). The path and `Path(alias=…)` carry the `slice.json` name of the id; the request model subclasses `ApiModel`, so `dog_id` arrives as `dogId`; and `body.model_dump()` hands the slice `dog_id` again. The `require_*` dependency declares the same `Path` alias.
- **Regenerate the spec once the route exists** (`.build-kit/CLAUDE.md` → *The OpenAPI spec is the source of truth*), then stage `docs/openapi.json` with the rest of the slice. The pre-commit hook will do it for you if you forget, but it will fail the commit doing so.
- **Every route requires an idempotency key**, its own or a webhook's derived one. `key: IdempotencyKey` is all a command route writes: the shared runtime answers 400 without it, echoes it and declares it in the spec.
- **`run_command()` runs the slice; never call `app.do()` or `execute()` yourself.** It takes a callable that builds the slice, because an instance runs once, and runs a fresh one when another append got in first. A concurrent duplicate's next attempt replays the first request. It returns what `do()` returned with the slice that ran, and raises `CommandConflictError`, a 409 `command_conflict`, when every attempt conflicted. Do not write a retry loop in a route.
- **`command_response()` answers.** `do()` returns the position of the last event recorded, or 0 when nothing was, and the response carries it in `X-Sequence-Position`, never in the body. A replay answers like the original. A command that recorded nothing and replayed nothing answers 204.
- **Clients need the position for read-your-writes.** It is the value `wait_for_tracked_position(context_name, position, timeout=...)` waits for, and what a caller sends to a view as `X-Sequence-Position-AtLeast` to poll for the write becoming visible — the two halves of the contract in `build-state-view/SKILL.md` → *The position contract*.
- **`status_code` is `HTTP_201_CREATED`, never `HTTP_200_OK`.** A command that succeeds appends events to the log, which is a creation whatever the slice's verb suggests.
- **`responses=` starts from `COMMAND_RESPONSES`.** Add the 404 when the route verifies an id, and override the 409's description with the slugs of the errors the slice raises, so that they reach `docs/openapi.json`.
- **A route with no body declares `response_class=Response`**, and one with a body `response_model=`.
- **The actor rule goes in `dependencies=[...]`, not in the handler.** The check completes inside the dependency, so the handler never receives the `Principal` and cannot start branching on it. The caller's identity reaches the recorded events, and scopes the idempotency tag, through the dependency's metadata, not through anything this route does.
- **Route handlers add NO telemetry code.** Do not import OpenTelemetry here, do not open a span, do not touch `metadata`. The HTTP span comes from `FastAPIInstrumentor` in `create_app()` and the command span from `{ProjectName}App.do()` — both already exist, one level above every slice.

### Error mapping

| What happens | Answer | Who answers |
|--------------|--------|-------------|
| `execute()` raises a `DomainError` subclass | 409 problem+json, its `problem_type` | the shared handler; no `try`/`except` in the route |
| `execute()` raises `NotFoundError` from `eventsourcing` | 404 | a `try`/`except` in the route |
| `run_command()` runs out of attempts | 409 problem+json `command_conflict` | the shared handler |
| The body or a parameter fails Pydantic validation | 422 | FastAPI |
| The key recorded a different request | 422 problem+json `idempotency_key_reused` | the shared handler |
| The key or delivery id is missing or malformed | 400 problem+json | the shared handler |
| Anything else | 500 | FastAPI |

---

## Step 5 — Acceptance tests (slice-level, GWT)

File: `tests/acceptance/snake_case({Context})/snake_case({SliceName})/test_snake_case({SliceName}).py`

One test for each specification, and besides those: the happy path, each rejection, each verified id, a replay and a reused key.

```python
from uuid import UUID, uuid4

from eventsourcing import NotFoundError, Tagged
from eventsourcing.testing.slices import given

from snake_case({ProjectName}).context.snake_case({Context}).events import (
    {EventName},
    {CreatedEventName},
)
from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).slice import (
    {SliceName}Slice,
    {ErrorName},
)
from snake_case({ProjectName}).shared import IDEMPOTENCY_TAG_KEY, IdempotencyKeyReused

# The given events and the slice share one id: an event outside the slice's
# consistency boundary makes `when()` raise.
_LICENCE_ID = uuid4()
_TAGS = [f"licence:{_LICENCE_ID}"]
_KEY = uuid4()


def _slice(reason: str = "fraud", key: UUID = _KEY) -> {SliceName}Slice:
    return {SliceName}Slice(
        licence_id=_LICENCE_ID,
        reason=reason,
        idempotency_key=key,
    )


def _issued() -> Tagged:
    return Tagged(
        decision={CreatedEventName}(licence_id=_LICENCE_ID, holder="Ada"),
        tags=_TAGS,
    )


def _cancelled_under(key: UUID, reason: str = "fraud") -> Tagged:
    # The key's tag goes twice: among the tags, and in the metadata, without
    # which the slice takes the event for another command's.
    tag = f"idempotency:{key}"
    return Tagged(
        decision={EventName}(licence_id=_LICENCE_ID, reason=reason),
        tags=[*_TAGS, tag],
        metadata={IDEMPOTENCY_TAG_KEY: tag},
    )


def test_snake_case({SliceName})_records_snake_case({EventName})() -> None:
    """Happy path: the event is tagged for its entity and its key."""
    given(_issued()).when(_slice()).then(
        Tagged(
            decision={EventName}(licence_id=_LICENCE_ID, reason="fraud"),
            tags=[*_TAGS, f"idempotency:{_KEY}"],
        ),
    )


def test_snake_case({SliceName})_refuses_an_unknown_licence() -> None:
    """The history holds no event of this licence."""
    given().when(_slice()).then_raises(NotFoundError)


def test_snake_case({SliceName})_refuses_a_cancelled_licence() -> None:
    """Invariant: a licence is cancelled only once."""
    given(_issued(), _cancelled_under(uuid4())).when(_slice()).then_raises(
        {ErrorName},
    )


def test_snake_case({SliceName})_replays_a_retry() -> None:
    """The same key records nothing, although the licence is cancelled."""
    given(_issued(), _cancelled_under(_KEY)).when(_slice()).then()


def test_snake_case({SliceName})_refuses_a_reused_key() -> None:
    """The same key with another reason is another request."""
    given(_issued(), _cancelled_under(_KEY)).when(_slice("other")).then_raises(
        IdempotencyKeyReused,
    )
```

### GWT API notes

- **GWT is lazy.** `when()` only checks the boundary; the slice runs when `then()` or `then_raises()` is called, so a test that stops at `when()` tests nothing. An instance runs once, so build a new one for each specification.
- `then()` compares `Tagged` **instances**, not classes: the decision and the tags, not the metadata. Construct the expected event with the same fields **and the same tags** the slice would emit.
- **One test per verified id**, with a history that lacks that entity, ending in `.then_raises(NotFoundError)`. For a command that names two ids, give the events of the one and leave out the other's.
- Cross-entity isolation can't be tested here (`.build-kit/CLAUDE.md` explains why GWT rejects out-of-boundary histories). Prove it in the **integration suite**: post two commands with different entity ids and assert both succeed.

A creating command adds a replay test: `references/creating.md`.

---

## Step 6 — Integration tests (API-level, TestClient)

File: `tests/integration/snake_case({Context})/test_snake_case({SliceName}).py`

These prove the FastAPI route wires the slice correctly and returns the right status codes, headers and bodies. They belong in `tests/integration/` — a separate test env from acceptance tests. **Send and assert camelCase keys**, as a client would.

**Use the shared `client` and `dcb_app` fixtures from `tests/integration/conftest.py`** — do not build a local `FastAPI()` and do not register any `dependency_overrides`. `client` wraps the real `create_app()` in a `with TestClient(...)` block, so each test runs the lifespan over its own in-memory store. Testing the real app is also the second line of defence against two slices claiming the same path — the first being the spec you grepped in Step 4.

```python
from typing import TYPE_CHECKING
from uuid import UUID, uuid1, uuid4

import pytest
from eventsourcing import Tagged

from snake_case({ProjectName}).context.snake_case({Context}).events import (
    {CreatedEventName},
)
from snake_case({ProjectName}).shared import IDEMPOTENCY_KEY_HEADER, POSITION_HEADER

if TYPE_CHECKING:
    from fastapi.testclient import TestClient

    from snake_case({ProjectName}).shared import {ProjectName}App


def _key() -> dict[str, str]:
    return {IDEMPOTENCY_KEY_HEADER: str(uuid4())}


@pytest.fixture
def licence_id() -> UUID:
    """Provide the id of the licence under test."""
    return uuid4()


@pytest.fixture
def licence(dcb_app: {ProjectName}App, licence_id: UUID) -> {CreatedEventName}:
    """Seed the event that issued the licence."""
    decision = {CreatedEventName}(licence_id=licence_id, holder="Ada")
    dcb_app.events.append([Tagged(decision=decision, tags=[f"licence:{licence_id}"])])
    return decision


@pytest.fixture
def path(licence_id: UUID) -> str:
    """Provide the command's address for that licence."""
    return f"/licences/{licence_id}/cancel"


@pytest.mark.usefixtures("licence")
def test_snake_case({SliceName})_answers_201_with_the_position(
    client: TestClient,
    path: str,
) -> None:
    """An empty body, and the position in a header."""
    response = client.post(path, json={"reason": "fraud"}, headers=_key())

    assert response.status_code == 201
    assert response.content == b""
    assert int(response.headers[POSITION_HEADER]) > 0


def test_snake_case({SliceName})_unknown_licence_answers_404(
    client: TestClient,
    path: str,
) -> None:
    """No event carries the id."""
    response = client.post(path, json={"reason": "fraud"}, headers=_key())

    assert response.status_code == 404


@pytest.mark.usefixtures("licence")
def test_snake_case({SliceName})_twice_answers_409(
    client: TestClient,
    path: str,
) -> None:
    """A new request for a cancelled licence conflicts with the rule."""
    client.post(path, json={"reason": "fraud"}, headers=_key())

    response = client.post(path, json={"reason": "fraud"}, headers=_key())

    assert response.status_code == 409
    assert response.headers["Content-Type"] == "application/problem+json"
    assert response.json()["type"] == "licence_already_cancelled"


@pytest.mark.usefixtures("licence")
def test_snake_case({SliceName})_retry_answers_like_the_original(
    client: TestClient,
    dcb_app: {ProjectName}App,
    path: str,
) -> None:
    """The same key records nothing more, and is echoed."""
    headers = _key()
    first = client.post(path, json={"reason": "fraud"}, headers=headers)

    retry = client.post(path, json={"reason": "fraud"}, headers=headers)

    assert (first.status_code, retry.status_code) == (201, 201)
    assert retry.headers[POSITION_HEADER] == first.headers[POSITION_HEADER]
    assert retry.headers[IDEMPOTENCY_KEY_HEADER] == headers[IDEMPOTENCY_KEY_HEADER]
    assert len(list(dcb_app.events.read())) == 2  # The issue and one cancellation.


@pytest.mark.usefixtures("licence")
def test_snake_case({SliceName})_reused_key_answers_422(
    client: TestClient,
    path: str,
) -> None:
    """The same key with another payload."""
    headers = _key()
    client.post(path, json={"reason": "fraud"}, headers=headers)

    response = client.post(path, json={"reason": "other"}, headers=headers)

    assert response.status_code == 422
    assert response.json()["type"] == "idempotency_key_reused"


@pytest.mark.parametrize(
    ("headers", "problem"),
    [
        ({}, "idempotency_key_missing"),
        ({IDEMPOTENCY_KEY_HEADER: str(uuid1())}, "idempotency_key_malformed"),
    ],
)
def test_snake_case({SliceName})_without_a_key_answers_400(
    client: TestClient,
    path: str,
    headers: dict[str, str],
    problem: str,
) -> None:
    """A version 4 or 7 UUID is required."""
    response = client.post(path, json={"reason": "fraud"}, headers=headers)

    assert response.status_code == 400
    assert response.json()["type"] == problem


def test_snake_case({SliceName})_missing_field_answers_422(
    client: TestClient,
    path: str,
) -> None:
    """Pydantic validation."""
    response = client.post(path, json={}, headers=_key())

    assert response.status_code == 422
```

The URL, the fields and the slug are the worked example again — use what you chose in Steps 3 and 4.

A creating route and a webhook have tests of their own, in `references/creating.md` and `references/webhook.md`.

**A guarded route needs two more tests than the ones above**: a **401** with no `Authorization` header at all, and a **403** as the wrong actor. Every authenticated request in the module shows which actor it speaks for, sending the headers from the auth fixtures in `tests/integration/conftest.py` beside its key — the `client` fixture itself stays anonymous. For a destructive command, arrange the history that would have made it **succeed** before asserting the 403; otherwise the test passes on a precondition failure and would keep passing with the rule removed. Assert `response.json()["detail"]` too, so the two refusal reasons cannot be confused for one another.

### Arranging prerequisite history

If the route under test needs events that another slice would normally have produced, **seed them as raw `Tagged` events** with `dcb_app.events.append([...])`, as the `licence` fixture does — never by driving the other slice's route or slice. The rules:

- **Each seeded fact is its own `@pytest.fixture`, declared in the test's signature** — never a helper called from the test body. Fixtures compose (a richer history depends on a simpler one), so a test names only the deepest fact it needs. This also makes ordering structural: pytest resolves the graph before the body runs, so seeding cannot accidentally happen after the request under test.
- **Ids get fixtures too**, so the arrangement, the request URL and the boundary tags all share one value. Slice-specific ids and histories live in the slice's own test module; the shared `conftest.py` holds only what every slice uses.
- **Return the seeded `Decision`** so the test can assert against exactly what it arranged.
- **Raw events, not another slice.** A test for this route should not have to satisfy some other slice's validation rules, nor break when they change — and raw events let a test construct histories a slice would legitimately refuse to produce.
- **Pass the events alone** — supplying `cb`/`after` re-introduces an append condition. Omitting both is the unconditional write a seed wants.
- **Tags must satisfy Selector tags ⊆ trigger tags.** Seeding under the wrong tag is silently invisible rather than an error.

`dcb_app` is the same application the routes use, reached via `client.app_state["dcb_app"]` — **not** `client.app.state`, which is a different object that never receives lifespan state.

---

## Step 7 — Wire the router into the central FastAPI app

**Mandatory for every slice.** In `src/snake_case({ProjectName})/main.py`, add the import and the `include_router` line inside `create_app()`:

```python
from snake_case({ProjectName}).context.snake_case({Context}).slice.snake_case({SliceName}).routes import (
    router as snake_case({SliceName})_router,
)

def create_app() -> FastAPI:
    ...
    app.include_router(snake_case({SliceName})_router)
```

Those two lines are the only per-slice change to `main.py` — the `lifespan` is **not** touched, and `src/snake_case({ProjectName})/shared/application.py` is never edited at all.

**Append the `include_router` line to the end of the block; do not reorder the existing ones.** Starlette serves the first route whose pattern fully matches, so a path parameter registered ahead of a literal it can match silently swallows that literal's requests and answers them from the wrong handler — no startup error, no log line. Appending keeps every already-working route ahead of yours. If this slice's path *could* match an existing literal path, redesign the address rather than relying on the order (`.build-kit/CLAUDE.md` → *Never let a literal segment sit where a path parameter could match it*).

Once the router is included the route exists on the real app, so **regenerate the spec and stage it with the slice** — the project's regeneration command is in `.build-kit/CLAUDE.md` → *The OpenAPI spec is the source of truth*, and it rewrites `docs/openapi.json` in place.

`docs/openapi.json` is the project's record of what URLs exist (`.build-kit/CLAUDE.md` → *The OpenAPI spec is the source of truth*). Confirm the diff adds exactly the path you intended and changes nothing else — a diff that *moves* an existing endpoint means this slice took a path another one was already using.

`create_app()` already calls `configure_telemetry()`, `instrument_app(app)`, `install_problems(app)`, `install_idempotency(app)` and `add_middleware(MetadataMiddleware)`, and `application.py` already overrides `do()` with `command_metadata()` and `command_span` around it — Step 0 established that. Those are process-wide, written once, and **not** per-slice edits: leave them alone. Your slice inherits its command span, the trace context, and the `correlation_id` / `created_at` on every event it emits, for free. Route handlers add no telemetry or metadata code — in particular, **a route never reads or writes event metadata itself**; see `.build-kit/CLAUDE.md` → *Event metadata*.

---

## UI Contract

**Only when handover is on** (the task's `Handover: on` line, else `"handover": true` in `.eventmodelers/config.json`; with it off, skip this section): once the command endpoint is built, invoke the `ui-contract` skill (write contract, `POST`): it publishes the contract
as the `## UI Contract` section of the slice's feedback-lane markdown node, which the slice export then carries in `slice.json` `notes[]`. Do not restate the format here — the skill owns it.

**Source for this stack:** the committed OpenAPI spec, read by `.build-kit/lib/ui_contract.py`. Regenerate the spec, then run the script with the route's `operation_id` and the slice definition you read in Step 1, quoted because the path may contain spaces:

```sh
hatch run docs:openapi
hatch run docs:python -- .build-kit/lib/ui_contract.py snake_case({SliceName}) ".build-kit/.slices/<contextSlug>/<sliceFolder>/slice.json"
```

Publish the `yaml ui-contract` block it prints verbatim. A non-zero exit is an implementation bug: fix the model or the alias, never the contract.

---

## Key patterns

- **Decision state lives on `self`.** `__init__` sets defaults; `@event` handlers mutate them; `execute` reads them.
- **Tags scope the boundary; state answers the invariant.** `Selector.tags` narrows the replay to the affected entity; the `bool`/`set`/counter on `self` then answers "has this already happened *here*?". Never rely on state alone without tags unless the invariant is genuinely system-wide.
- **Selector tags ⊆ trigger tags.** Every tag your selector asks for must be present on the event you emit; otherwise the next command replays a version of history that doesn't include it.
- **Raise, don't return errors.** A refused command raises a `DomainError` subclass, which the shared handler answers; an unknown id raises `NotFoundError`, which the route answers.
- **A retry records nothing.** The key is in the boundary and on the events, and `execute()` looks for it first.
- **Run through `run_command()`.** It retries a conflicting append with a fresh slice; a route writes no loop of its own.
- **One application for the whole process.** Slices never subclass `DcbApplication`. Each `DcbApplication()` instance gets its *own* in-memory store, so per-slice applications silently cannot see each other's events — a member invited through one endpoint would be invisible to the next.
- **The application's lifetime belongs to the FastAPI lifespan.** `DcbApplication` is a context manager; hold it with `with`, never `lru_cache`, which has no teardown hook and so would skip `close()` (and, under Postgres, the connection-pool teardown).
- **Emitted events carry trace context for free.** `{ProjectName}App.do()` opens the command span and puts the `traceparent` into the event-metadata contextvar, from which every `Tagged` event constructed inside `execute()` inherits it. Never set `metadata["traceparent"]` by hand in a slice, and never pass `metadata=` to `trigger_event` for this purpose — that bypasses the contextvar and produces events that link to nothing.

---

## Files to create

```
docs/
    openapi.json                                          # REGENERATED, not hand-written
src/snake_case({ProjectName})/
    main.py                                               # EDITED, not created — one import + one include_router line
src/snake_case({ProjectName})/shared/
    __init__.py                                           # SHARED RUNTIME — the only import path for slices
    api.py                                                # SHARED RUNTIME — verified in Step 0; never written per-slice
    problem.py                                            # SHARED RUNTIME — verified in Step 0; never written per-slice
    idempotency.py                                        # SHARED RUNTIME — verified in Step 0; never written per-slice
    command.py                                            # SHARED RUNTIME — verified in Step 0; never written per-slice
    metadata.py                                           # SHARED RUNTIME — verified in Step 0; never written per-slice
    telemetry.py                                          # SHARED RUNTIME — verified in Step 0; never written per-slice
    application.py                                        # SHARED RUNTIME — verified in Step 0; NOT edited by a slice
src/snake_case({ProjectName})/context/snake_case({Context})/
    events.py                                             # add new event `Decision` here (shared across slices)
src/snake_case({ProjectName})/context/snake_case({Context})/slice/
    __init__.py                                           # created by the context's first slice: header + one-line docstring
src/snake_case({ProjectName})/context/snake_case({Context})/slice/snake_case({SliceName})/
    __init__.py                                           # package marker
    slice.py                                              # the slice and its domain errors — no application class
    routes.py                                             # FastAPI router with POST endpoint
tests/acceptance/snake_case({Context})/snake_case({SliceName})/
    test_snake_case({SliceName}).py                       # slice-level GWT tests (eventsourcing.testing.slices)
tests/integration/snake_case({Context})/
    test_snake_case({SliceName}).py                       # API-level tests (fastapi.testclient.TestClient)
```
