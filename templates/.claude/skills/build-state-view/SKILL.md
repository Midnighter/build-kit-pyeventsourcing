---
name: build-state-view
description: Implements a pyeventsourcing state-view slice (read model / projection — on-demand replay or materialized view, FastAPI GET route, pytest tests) from a slice.json definition
---

# Build State View Slice

> Before doing anything else, read the slice definition from `.build-kit/.slices/<contextSlug>/<sliceFolder>/slice.json`. This file is the **source of truth** for all fields, events, and read-model shape. Never invent fields not defined there.
>
> **These two path segments are lowercase slugs, not snake_case**, and they slug differently from each other — they are written by the `load-slice` skill, which owns the rules:
>
> - `<contextSlug>` — the context lowercased, spaces to hyphens, non-alphanumeric removed (`"My Ctx"` → `my-ctx`). Falls back to `default` when the slice has no context.
> - `<sliceFolder>` — the slice title lowercased with **all spaces removed** and any `slice:` prefix stripped (`"View Dog Profile"` → `viewdogprofile`).
>
> So `ViewDogProfile` in the `Kennel` context reads from `.build-kit/.slices/kennel/viewdogprofile/slice.json`. Do **not** use the `snake_case(...)` form here — that convention applies to the generated Python paths below, not to this directory. If the path you derive is missing, list the context directory rather than guessing.

Project-wide conventions (tooling, pre-commit, test layout) live in `.build-kit/CLAUDE.md`. Consult it for anything not specific to building a slice.

---

## What a State View Slice is

A state-view slice is a **read model / projection**. It follows events emitted
by state-change slices in the same context and evolves them into queryable
state.

This can be done in one of two broad ways:

1. **On-demand**: The projection is rebuilt from the event store on every query. This is the simplest approach. It has the benefit that the view is always up-to-date with the event store, but it also means that every query hits your event store and prevents optimizations like caching or indexing.
2. **Materialized**: A `ReadModelPolicy` keeps a standalone view up to date in the background, run by an `EventProcessor`. The view is a tracking recorder: `POPOTrackingRecorder` (in-memory, the default, processed in the API) or `PostgresTrackingRecorder` (durable, processed in the worker). This allows for faster queries and avoids hitting the event store on every query, but it also means that the view may be stale if its processor hasn't caught up with the event store, and a durable view requires additional infrastructure.

Check any comments in the slice definition for guidance on which approach to use. If none is given, default to **on-demand**.

---

## Step 0 — Verify the shared runtime

A slice is built *on* the shared runtime; it never carries a copy of it. Before reading the slice definition, confirm each of these exists — under `src/snake_case({ProjectName})/` unless another path is given:

| Module | If missing |
|--------|------------|
| `__init__.py` | `.build-kit/CLAUDE.md` → *First-time project setup* |
| `context/__init__.py` | ditto — the import contracts name `context`, so it exists before the first context does |
| `shared/__init__.py` | ditto — the one import path for everything in `shared/` |
| `shared/api.py` | ditto — every response model subclasses its `ApiModel` |
| `shared/problem.py` | ditto — `shared/__init__.py` re-exports it, so nothing in `shared` imports without it |
| `shared/idempotency.py` | ditto — the module and its tests are in `.build-kit/references/idempotency.md`; a view uses nothing from it, but `shared/__init__.py` re-exports it |
| `shared/command.py` | ditto — a view uses nothing from it, but `shared/__init__.py` re-exports it |
| `shared/metadata.py` | ditto — the module and its tests are in `.build-kit/references/metadata.md` |
| `shared/telemetry.py` | ditto — the module and its tests are in `.build-kit/references/telemetry.md` |
| `shared/application.py` | ditto — including the `do()` override and the `command_metadata()` / `command_span` inside it |
| `shared/view.py` | ditto — the position headers and helpers every view route imports |
| `shared/supervisor.py` | ditto — the module and its tests are in `.build-kit/references/supervisor.md` |
| `tests/unit/test_view.py` | ditto — pins `is_behind` and `view_headers`, whose `None` branches are otherwise untested |
| `main.py` | ditto — including `configure_telemetry()`, `instrument_app()`, `instrument_recorder()`, `install_problems()`, `install_idempotency()` and `add_middleware(MetadataMiddleware)` |
| `worker.py` | ditto — compose runs it and the import contracts name it |
| `health.py` | `.build-kit/CLAUDE.md` → *Supervising projections*; holds the `/livez` and `/readyz` routes, which the first slice that registers a processor adds — the **materialized** approach registers one, the on-demand approach never does |
| `shared/auth.py` | `.build-kit/CLAUDE.md` → *Authentication and authorisation*; needed once this slice's screen names an actor — **its absence is invisible**, since an unguarded view answers 200 to anyone |

A missing module is an incomplete setup, not an opt-out — in particular, **do not skip a slice's instrumentation because `telemetry.py` is absent.** Create what is missing, run the test suites, and commit it on its own as a `chore:` **before** starting the slice: a slice commit may not touch `shared/`, and a shared-runtime module folded into a `feat:` commit is unreviewable.

If everything is present, change nothing. Import from `snake_case({ProjectName}).shared`, never from a module inside it, and move on.

---

## Step 1 — Read the slice.json

From the slice definition, extract:
- **sliceName** — the projection name (becomes the view class name and the route handler name)
- **context** — the bounded context (used to find `src/snake_case({ProjectName})/context/snake_case({Context})/events.py`)
- **events[]** — events this projection consumes
- **readModel / fields** — the shape of the entries this projection exposes
- **specifications[]** — test scenarios. If empty, still write at least one happy-path test (entity exists, projection returns expected fields) and one for the absent case (a single-entity view answers 404, a collection view an empty 200).
- **approach** — on-demand or materialized, per the rule above.

> **Slice documentation**: the slice's own `description` (slice.json, top level — markdown with the general rules and information about the slice) states what the slice covers and which rules apply. Read it before building; its rules, defaults and constraints are requirements like the specifications (never override them, never invent beyond them), and an `## Implementation Guidelines` section in it is to be followed. Absent when the slice has none.

> **Business rules**: slice.json may carry a top-level `businessRules` (markdown) — the slice's *general* business rules. They are context only: the GWT `specifications[]` are the concrete, stronger source, so derive behaviour and tests from the scenarios. Read the rules first to understand the intent; where a scenario contradicts a rule, follow the scenario and flag the gap in a code comment or with `npx @eventmodelers/cli info "<line>" --kind note` instead of silently resolving it. A rule no scenario illustrates is a gap too: note it, don't invent behaviour.

> **Chapter info**: if `chapters.json` exists in the context folder (next to `index.json`, the parent of the slice's folder), read it too. Take the entry whose `id` equals the slice's `chapterId`: its `description` (markdown on what the chapter covers) and, for the lane the slice's elements sit in (match their `lane` / `aggregate` to a lane `label`), that lane's `description`. They carry the same weight as the slice documentation — rules, defaults and constraints are requirements, an `## Implementation Guidelines` section is to be followed — and where they conflict with the slice's own `description`, the slice wins. Skip silently when the file, the entry or the descriptions are absent.

> **Comments & description**: each element carries a `comments: string[]` array (board comments) and a `description` field — use them as implementation hints, and resolve consumed comments via `POST <BASE_URL>/api/org/<ORG_ID>/boards/<BOARD_ID>/nodes/<nodeId>/comments/<commentId>/resolve`. When `/connect` finds no credentials (as in a `run --local` build), skip resolving comments and don't ask for them.

### Placeholder grammar

Every placeholder in the templates below is **PascalCase**. There is only one form; derive it once from `sliceName` and reuse it verbatim.

| Placeholder | Derived from | Example |
|-------------|--------------|---------|
| `{SliceName}` | `sliceName` in PascalCase | `ViewDogProfile` |
| `{EventName}` | event type in PascalCase | `DogRegistered` |
| `{Context}` | bounded context in PascalCase | `Kennel` |
| `{ProjectName}` | `project.name` in `pyproject.toml`, PascalCase | `MyProject` |

`{ProjectName}` is the one placeholder that does **not** come from the slice definition — read it once from `[project] name` in `pyproject.toml`. It is already fixed for the whole repository, so `snake_case({ProjectName})` is simply the existing top-level package under `src/`; confirm it there rather than deriving a name that does not exist on disk.

Filesystem paths, Python module names, and method names are **derived from the PascalCase placeholder at code-generation time**, not carried as separate placeholders:

- Python module / package path → lowercase PascalCase split on word boundaries, joined with `_` (e.g. `ViewDogProfile` → `view_dog_profile`).
- Query method name → same as the Python module (snake_case).
- Environment-variable prefix → the snake_case form upper-cased, written `upper_snake_case({SliceName})` (e.g. `ViewDogProfile` → `VIEW_DOG_PROFILE`). Only the materialized approach uses this.

Apply these transforms mechanically; do not introduce new placeholder tokens.

**The URL is not on this list** — see *Addressing the view* below.

---

## Addressing the view

This applies to **both** approaches. Work the URL out before writing the route; the full rule and its table live in `.build-kit/CLAUDE.md` → *API addressing*.

A view is addressed by **the situation the reader is looking at**, never by the projection that produces it. `/view-dog-profile/{entityId}` names a build artefact and forces the client to know how the read model was implemented; `/dogs/{dogId}/profile` names what they asked for.

1. **Take the entity from the boundary tags** — the decision you make in *Consistency boundary tags* below. `tags=[f"dog:{dog_id}"]` gives `/dogs/{dogId}`. Pluralise the tag kind and kebab-case it.
2. **Name the situation**, not the slice: `profile`, `itinerary`, `upcoming-arrivals`, `cancellation-context`. Strip the `View`/`Get`/`List` verb — it is carried by the HTTP method.
3. **Collection and search views** have no single entity to nest under. They live at the root and take query parameters: `GET /available-stays?from=…&to=…&guests=2`. A globally-scoped view (`tags=[]`) is addressed the same way.

Path and query parameters are named as `slice.json` names them, and the handler declares each camelCase one with `Path(alias=…)` or `Query(alias=…)` — `.build-kit/CLAUDE.md` → *API names*.

```
ViewDogProfile     + tags=[f"dog:{dog_id}"]    ->  GET /dogs/{dogId}/profile
ViewHostArrivals   + tags=[f"host:{host_id}"]  ->  GET /hosts/{hostId}/upcoming-arrivals
SearchAvailableStays (no single entity)        ->  GET /available-stays?from=…&to=…
```

4. **Check the path is free — and that nothing already registered can match it.** `grep` it in `docs/openapi.json` — the committed spec is the source of truth for what already exists (`.build-kit/CLAUDE.md` → *The OpenAPI spec is the source of truth*). Two views over the same entity are fine and expected (`/dogs/{dogId}/profile` and `/dogs/{dogId}/history`); two views on the *same path* are a bug. A literal segment where an existing path has a parameter is a subtler bug: `GET /dogs/strays` never reaches its own handler once `GET /dogs/{dogId}` is registered ahead of it, and the spec shows both paths quite happily. Keep collection views at the root — `GET /stray-dogs` — rather than depending on registration order (`.build-kit/CLAUDE.md` → *Never let a literal segment sit where a path parameter could match it*).

5. **Tag the router with the entity, not the slice** — `tags=["dogs"]`, the same pluralised kebab-case kind you took from the boundary tags in step 1. That is what groups this view with every command and every other view over the same entity in `/docs`; a per-slice tag renders a flat list of one-endpoint sections. A collection view has no entity in its path but still has one as its **subject** — `GET /course-catalogue` is tagged `courses`, not `course-catalogue`. Reuse the exact spelling an existing slice already uses for that entity — `grep '"tags"' docs/openapi.json` — or the two render as separate groups.

The slice name still has to be traceable, so it moves into `operation_id="snake_case({SliceName})"` on the route. That, not the tag, is what links the endpoint back to the slice that built it.

---

## Step 2 — Ensure the shared events module exists

Each context has one `src/snake_case({ProjectName})/context/snake_case({Context})/events.py` module holding every domain event for that context — events are shared across slices in the same context. A view **consumes** events emitted by other (state-change) slices; do not redefine them here.

File location: `src/snake_case({ProjectName})/context/snake_case({Context})/events.py`.

### Event pattern (for reference — the state-change slice is what creates these)

```python
from eventsourcing.pydantic import Decision


class {EventName}(Decision):
    """{one-line description of what this event means}."""

    first_field: str
    second_field: int
    # data fields from slice.json — use snake_case even if slice.json uses camelCase.
    # No aliases: an event is stored data, not the public API.
```

> The template omits the copyright header and module docstring for brevity. Every real file needs them — commit the result and let pre-commit surface anything you missed (see `.build-kit/CLAUDE.md`).

If the view depends on an event type that isn't in `events.py` yet, add it. Never remove existing event types.

---

## Consistency boundary tags

This applies to **both** approaches — decide it before writing the projection.

In DCB, `Selector.tags` scopes the replay: the app only rebuilds view state from events that carry **all** of the selector's tags. Empty `tags=[]` means "every event of this type, everywhere" — for a single-entity read model that is almost never what you want.

Pick the tag values from the query arguments — never invent them, never derive them from wall-clock or generated data:

| View scope | `tags=` should be |
|------------|-------------------|
| "Show one user's profile" | `[f"user:{user_id}"]` |
| "Show one licence's history" | `[f"licence:{licence_id}"]` |
| "Show one organisation's roster" | `[f"orga:{orga_id}"]` |
| Two entities together (rare) | `[f"user:{user_id}", f"orga:{orga_id}"]` |
| **Truly global** (system-wide dashboard, singleton config) | `[]` — and justify it in the docstring |

**A view with `tags=[]` reads by event type alone, and UmaDB indexes tags, not types.** Such a read scans the whole store, so it slows down as the store grows: at a million events, a type-only read of about 1,300 events took 1.6 s, where a tagged read takes under a millisecond. Small stores don't notice, and the fix belongs in UmaDB, so build the view as usual and say in its docstring that it reads by type alone.

Whatever you pick must satisfy the **Selector tags ⊆ trigger tags** rule in `.build-kit/CLAUDE.md` — check the emitting slice's `trigger_event(..., tags=...)` call, not just the slice.json.

---

## Error mapping

Applies to the GET route in both approaches:

| Exception | HTTP status |
|-----------|-------------|
| The view has not reached the caller's `X-Sequence-Position-AtLeast` | `425 Too Early` — empty body, **checked before the 404** |
| **Single-entity** view finished with the entity absent (on-demand: `view.found is False`; materialized: the view's getter returns `None`) | `404 Not Found` |
| **Collection** view finished with nothing to show | `200 OK` with an empty collection — **not** a 404 |
| A path, query or header value fails validation, such as a malformed `UUID` id | `422 Unprocessable Entity` — FastAPI does this automatically |
| Anything else | let FastAPI return `500` |

**Views read, they don't decide.** If the requested entity has no events, return 404; otherwise return the projection. Do not raise domain errors from a projection.

**The 425 comes first, and the order is load-bearing.** A caller polling for the entity it just created has not yet been caught up to; answering 404 tells it the entity does not exist, and it stops polling. Staleness outranks absence.

**Only a single-entity view has an absence case at all.** A collection view answers an empty store with an empty collection and a 200 — that is a complete answer, not a missing resource, and a client that asked "what is in the catalogue?" is entitled to hear "nothing". Do not add a 404 branch to a collection view to make it match the template; the precondition check still comes first either way, because it guards the response as a whole rather than the lookup.

---

## The position contract

This applies to **both** approaches, and both references implement it in their Step 4. The reasoning is in `.build-kit/CLAUDE.md` → *View positions*; the rules are:

1. **Every view response reports the position it reflects**, in the `X-Sequence-Position` response header — on the 200, on the 404, and on the 425. The header is **omitted** when the position is `None`, which means the store is empty (on-demand) or the projection has processed nothing yet (materialized). Never substitute `0`.
2. **Every view route accepts an optional `X-Sequence-Position-AtLeast` request header.** When the view has not reached it, answer an empty `425 Too Early` — before the 404. When the header is absent, there is no precondition and the route behaves exactly as it always did.

Both come from `src/snake_case({ProjectName})/shared/view.py` (`PositionAtLeast`, `VIEW_RESPONSES`, `NOT_FOUND_RESPONSE`, `is_behind`, `view_headers`, `too_early`) — a view route imports them from `snake_case({ProjectName}).shared`, it does not restate them. `VIEW_RESPONSES` covers the 200 and the 425; a single-entity view that can 404 spreads `NOT_FOUND_RESPONSE` in alongside it, so the position header is documented on that response too. The position itself is `view.last_known_position` for an on-demand view and `materialized_position(view)` for a materialized one.

This is what makes read-your-writes checkable: a client keeps the `X-Sequence-Position` of a command's answer and polls the view with it as `X-Sequence-Position-AtLeast`, on whatever interval it chooses. **The route never blocks and never waits** — no `view.wait_for_tracked_position()` in a handler.

---

## The actor rule

This applies to **both** approaches, and both references wire it in their Step 4. The
slice's **screen** element names the lane that may read this view; decide the rule before
writing the route.

A read rule is the one most easily left out, because an open `GET` breaks nothing visible —
it only shows the wrong person somebody else's data, quietly and for as long as the route
exists. Where the view is addressed by a subject's own id (`/students/{studentId}/...`),
the rule is almost always **ownership**: the id in the path must equal the one the caller's
token names.

- **The project has `src/snake_case({ProjectName})/shared/auth.py`** — use the `require_*`
  dependency for the screen's lane, in the decorator's `dependencies=[...]`. A new lane's
  dependency goes into `shared/auth.py` and `shared/__init__.py` in a `chore:` commit first.
- **It has no `auth.py` and this slice's screen names an actor** — create it first and
  commit as a `chore:`, per `.build-kit/CLAUDE.md` → *Authentication and authorisation*.
- **The board draws the screen in more than one actor's lane** with no rule distinguishing
  them (a public catalogue, say) — require identity alone, and do not invent a narrower
  rule the board does not show. Equally, do not widen an owner-scoped view so an
  administrator can read it: that is a new slice with its own screen.

---

## Steps 3–7 — follow the reference for your chosen approach

Now read **one** of the following and follow its Steps 3–7. Do not read both.

| Approach | Reference |
|----------|-----------|
| On-demand (default) | `references/on-demand.md` |
| Materialized | `references/materialized.md` |

Each reference covers the projection module, the FastAPI route, acceptance tests, integration tests, app wiring, and its own files-to-create tree.

---

## UI Contract

**Only when handover is on** (the task's `Handover: on` line, else `"handover": true` in `.eventmodelers/config.json`; with it off, skip this section): once the read endpoint is built, invoke the `ui-contract` skill (read contract, `GET`): it publishes the contract
as the `## UI Contract` section of the slice's feedback-lane markdown node, which the slice export then carries in `slice.json` `notes[]`. Do not restate the format here — the skill owns it.

**Source for this stack:** the committed OpenAPI spec, read by `.build-kit/lib/ui_contract.py`. Regenerate the spec, then run the script with the route's `operation_id` and the slice definition you read in Step 1, quoted because the path may contain spaces:

```sh
hatch run docs:openapi
hatch run docs:python -- .build-kit/lib/ui_contract.py snake_case({SliceName}) ".build-kit/.slices/<contextSlug>/<sliceFolder>/slice.json"
```

Publish the `yaml ui-contract` block it prints verbatim. A non-zero exit is an implementation bug: fix the model or the alias, never the contract.
