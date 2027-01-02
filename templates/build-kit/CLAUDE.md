# Project notes for Claude

Conventions and gotchas that apply to every file in this repo. Skills should describe **what** to build; this file records **how** to keep it committable.

Placeholders below follow the build skills: `{ProjectName}` is `[project] name` in `pyproject.toml`, and `snake_case({ProjectName})` is the single top-level package under `src/` — confirm it on disk rather than deriving it.

## Tooling

- **hatch** manages every Python environment. Never call `python`/`pip`/`pytest` directly — use `hatch run dev:<command>` or `hatch shell dev`. Each test suite has its own env: `unit-tests`, `acceptance-tests`, `integration-tests`, `documentation-tests`.
- **Run a suite as `hatch run <env>:run`.** Each of those four envs defines its own `run` script that runs that suite's directory with coverage. Running the whole set is four invocations, one per env; there is no single command that runs everything.
- **Narrow a run as `hatch run <env>:run -- <path>`**, for example `hatch run unit-tests:run -- tests/unit/test_projection.py -q`. The path is relative to the project root. Any argument replaces the coverage flags; flags alone (`-- -x`) still run only that suite.
- **Arguments always follow `--`**, so hatch cannot mistake one for its own option.
- **Always go through `<env>:run`, never call `pytest` in a suite's env yourself.** `[tool.pytest.ini_options] testpaths = ["tests"]` is global, so a bare `pytest` collects **every** suite from inside a single suite's env — where the other suites' dependencies are absent, and where the duplicate basenames below collide. The `run` scripts narrow `testpaths` to their own suite.
- **pre-commit** runs on every commit. All hooks must pass; the list is authoritative in `.pre-commit-config.yaml`.
- **Commit each unit of work.** When a coherent chunk is done (a slice, a bug fix, a refactor), commit it. `git commit` triggers the pre-commit hooks, which is the intended way to catch header/docstring/style violations — don't rely on eyeballing the compliance rules below. If a hook rewrites files, stage the result and re-run until the commit succeeds.

## Pre-commit compliance rules

**A slice commit holds one slice and nothing else.** The `build-kit-commit-scope` hook checks every commit that touches a slice folder (`src/{package}/context/{context}/slice/{slice}/`): no file outside that slice, its tests and the shared files the skills edit; no change to `pyproject.toml`, the lock files or anything under `src/{package}/shared/`; and an acceptance test per specification. When it rejects a file as out of scope, unstage it and commit it separately. Missing shared runtime goes first, as a `chore:`, and a command slice an automation has to build goes first too, as its own commit. `npx @eventmodelers/cli run-checks` runs the same checks before you stage.

**Bounded contexts never import each other, slices never import each other, and only `main.py` and `worker.py` import slices.** Those two wire slices in, each importing their routers or processors. A slice takes shared code from `snake_case({ProjectName}).shared`, never from a module inside it. An automation therefore cannot react to another context's event by importing its class: it needs a translation into its own context. The `hatch-architecture-check` hook runs the import contracts in `pyproject.toml`, which reject each of these.

Every new Python module must satisfy these before it can be committed:

- **Copyright header** on line 1: `# Copyright {YYYY} {ProjectAuthor}` (ruff `CPY001`), where `{ProjectAuthor}` is the `name` from `[project] authors` in `pyproject.toml` — copy the exact spelling already used by existing modules.
- **Module docstring** immediately after the header (`D100`).
- **Class docstring** on every public class (`D101`).
- **Method/function docstring** on every public callable (`D102`, `D103`, `D104` for packages).
- **`raise ... from exc`** when re-raising inside `except` (`B904`).
- **String exception messages** go into a variable first, then `raise` (`EM101`).
- **Trailing commas** in multi-line calls / literals (`COM812`).
- **Imports sorted** — first-party is `src` / the project package name (`I001`).
- **A forwarding `**kwargs` stays unannotated.** `ANN003` (missing annotation) is in `[tool.ruff.lint] ignore`; annotating it `Any` to "fix" that trips `ANN401` instead, so the module cannot be committed either way. This comes up wherever a subclass forwards constructor arguments it does not name — confirm the ignore is still present before relying on it.

## FastAPI / Pydantic gotchas

- **Depend on `Annotated[T, Depends(...)]`, not `T = Depends(...)`.** The old form trips `FAST002` and `B008`.
- **Pass `body.model_dump()` to a slice, never `model_dump(by_alias=True)`.** The first keys by the Python names a `Slice` accepts, the second by the camelCase API names. See *API names*.
- **Pydantic model fields need runtime type imports.** `from __future__ import annotations` + PEP 563 is fine for everything *except* types that appear as `BaseModel` fields — Pydantic can't rebuild the schema when the class is under `TYPE_CHECKING`. Import such types at runtime and silence `TC003` with a `# noqa: TC003` comment on that specific line.
- **Dependency factories read from `request.state`, never `lru_cache`.** `get_application` (state-change / on-demand views) and per-slice view getters such as `get_snake_case({SliceName})_view` (materialized views) read the object the lifespan already yielded into `request.state` — they don't construct or cache anything themselves. `lru_cache` has no teardown hook and would pin the first test's instance across every later test; since nothing here uses it, integration tests need no `dependency_overrides` at all.
- **A dependency that sets a contextvar must be `async def`.** A sync `def` dependency runs in the threadpool on a copied context, so the value never reaches the route — silently. See *Authentication and authorisation*.
- **A dependency's parameter types must be importable at runtime.** `def get_application(request: Request)` with `Request` under `TYPE_CHECKING` makes FastAPI fail to resolve the annotation and silently treat `request` as a *query parameter* — every call then 422s with `{'loc': ['query', 'request'], 'msg': 'Field required'}`. Import such types at runtime and silence `TC002` with a `# noqa` on that line, same as for Pydantic field types.

## Observability

OpenTelemetry covers three seams the library gives no help with: the command path, the event store, and the projection threads — where a failure is silent by construction (a dead processing thread leaves a view quietly stale). All five hooks below are plain public methods or attributes; **nothing here monkeypatches the library.**

- **`src/snake_case({ProjectName})/shared/telemetry.py` is shared runtime, written once at *First-time project setup*.** The module and its tests are in **`.build-kit/references/telemetry.md`** — copy them from there rather than deriving them from the bullets below, which are the *why*, not the source. If you are building a slice in an existing project and this file is missing, that project was set up incompletely: create it and its wiring first, commit as a `chore:`, then build the slice. Never write it per-slice, and never skip a slice's instrumentation because it is absent. Its contract:
  - `configure_telemetry()` — idempotent; called once from `create_app()`. Installs an SDK **only** when `OTEL_EXPORTER_OTLP_ENDPOINT` is set and `OTEL_TRACES_EXPORTER` is not `none`. Honour the standard `OTEL_*` variables; do not invent project-specific ones.
  - `command_span(slice_)` — used by `{ProjectName}App.do`, and by an automation's `policy()` around `execute()`.
  - `save_span(perspective, tracking)` — used by `{ProjectName}App.save`.
  - `consumer_span(envelope, name)` — used by a view policy's `process_event` and an automation's `policy()`.
  - `instrument_recorder(app)` — wraps `app.recorder.append`/`.read` at the instance level. Call it **after** `{ProjectName}App()` is constructed; `recorder` is set in `__init__`.
- **Off by default, and that is a no-op tracer, not a cheat.** With no endpoint configured no `TracerProvider` is ever installed and `get_tracer()` returns a proxy to `NoOpTracer` — no exporter threads, no network, no I/O. It is *not* literally free: every no-op span still does one `contextvars` attach/detach. Cheap enough to leave in hot paths, not cheap enough to claim "zero overhead".
- **`application.py` gains exactly two written-once overrides: `do()` and `save()`.** These are the only exceptions to *"`application.py` is never edited"* — and they are written **once**, not per slice. Adding a slice still touches `main.py` only. `do()` runs the library's `do()` inside `command_metadata()` and `command_span`, because `trigger_event` fires inside `execute()`. `save()` runs the library's `save()` inside `save_span`, which is what covers an automation's append: its processor calls `save()` and never `do()`.
- **Every save gets a span**, named `save {SliceName}`, or `checkpoint {processor}` when a processor saves only its tracking position. The library's `do()` calls `self.save()`, so a route's save span is a child of its command span; a processor's save roots a trace of its own, joined to its consumer span by `correlation_id`.
- **`do()` serves commands and on-demand view replays both, so dispatch the span name.** `isinstance(s, CommandSlice)` gets a command span; anything else is a replay. A blanket `command_span` around `do()` mislabels every on-demand view query.
- **Trace context travels in `Tagged.metadata`, via `set_metadata`** — never by mutating events one at a time. `metadata` defaults from a contextvar, so every event constructed inside that block inherits the `traceparent` automatically, and it round-trips through the store (a `jsonb` column under Postgres) to reach the consumer.
- **Only write `traceparent` when the carrier is non-empty after `inject()`.** Under a no-op tracer the span context is invalid and `inject()` writes nothing; don't turn that into a `{"traceparent": None}` entry.
- **On extract, guard `span_ctx.is_valid` before building a `Link`.** Events written while telemetry was off carry no traceparent, and events replayed after a processor restarts may link to traces already outside the retention window — neither is a bug.
- **Consumer spans are links, never children.** Two independent reasons: the producing span ended long before (often minutes), and `EventProcessor`'s processing thread is a bare `threading.Thread`, which does **not** inherit contextvars — so ambient propagation is not merely wrong here, it is impossible. Use `SpanKind.CONSUMER` with a `Link`, per the OTel messaging conventions for temporally decoupled producers and consumers.
- **Instrumentation must never swallow an exception.** A span context manager that suppresses is the blanket `try/except` around `process_event` wearing a different hat: it advances past a poison event and diverges the view from the log permanently while `/livez` and `/readyz` both still report 200. Record the exception on the span and **re-raise**, so the supervisor still sees the thread die.
- **Guard `None` in metrics.** `recorder.head()` and `max_tracked_position()` both return `int | None`. Before a projection has processed anything its lag is *undefined*, not zero — skip the observation rather than reporting a fake backlog.
- **All three spans set a `correlation_id` attribute** — `command_span` and `save_span` off the context, `consumer_span` off the envelope, since the `EventProcessor` thread inherits no contextvars. That makes traces and the event log **joinable in both directions** without either becoming the other's source of truth. See *Event metadata*.
- **`opentelemetry-api` is a required dependency; only the *SDK* belongs to the `telemetry` extra, and the `dev` env alone.** Split them deliberately: `telemetry.py` and the `do()` override import from the API at module scope, so an API that is merely optional breaks every suite at import time — the no-op path is an API-level proxy to `NoOpTracer` and still needs the API installed. Put `opentelemetry-api` in `[project] dependencies` and **not** in the extra as well; listing it in both lets the extra pin or reinstall it independently of the base requirement. The extra holds sdk/exporter/instrumentation only. The test suites deliberately do not install *that*, so they exercise the no-op path. Don't add the SDK to a test env to assert on spans; construct an in-memory provider inside the test instead.

## Event metadata

Every recorded event carries three general-purpose keys in `Tagged.metadata`: `correlation_id` (the flow it belongs to), `causation_id` (the event that caused it), and `created_at` (when the unit of work that wrote it ran). They ride on the **envelope, not the `Decision`**, so adding them changes no event schema and needs no migration.

- **`src/snake_case({ProjectName})/shared/metadata.py` is shared runtime, written once at *First-time project setup*.** The module and its tests are in **`.build-kit/references/metadata.md`** — copy them from there rather than deriving them from the bullets below, which are the *why*, not the source. Same repair rule as `telemetry.py`: a project missing it was set up incompletely, so create it and its wiring first and commit as a `chore:`.
- **Metadata is seeded centrally, at two places — three once a project has actors.** `MetadataMiddleware` puts a `correlation_id` in context per HTTP request; `{ProjectName}App.do` seeds `created_at` always, and `correlation_id` only when absent; and, in a project with `auth.py`, the auth dependency seeds the caller's `principal_id`/`principal_type` (see *Authentication and authorisation*). Each is the only place that knows its fact — the request, the unit of work, the caller. An automation's events get their `correlation_id` and `causation_id` from the library's `EventProcessor`, which takes both from the trigger. **Slices and routes never touch metadata** — a slice that reaches for it is a slice that will disagree with the next one.
- **`MetadataMiddleware` must be pure ASGI, not `BaseHTTPMiddleware`.** The latter runs the endpoint in a separate anyio task, so a contextvar set in its `dispatch` never reaches the route and the metadata silently arrives empty. This is the single most likely way to ship a `correlation_id` that is always freshly minted and never the client's.
- **A client-supplied `correlation_id` is sanitised, never trusted.** It lands in a `jsonb` column, the logs, and a response header, so bound it and reject control characters. Replace an unusable one outright rather than truncating: a stored id is then either exactly what the client sent or one we minted, never a mangled prefix of the two.
- **`causation_id` is derived locally, always, and is never accepted from a client.** The invariant it buys is that every `causation_id` resolves to an event id in our own log. That is also why a **root command carries no `causation_id` at all**: an HTTP command has no causing *event*, and minting an id that resolves to nothing would break exactly the invariant that justified rejecting the client's. A root is still unambiguous — `correlation_id` present, `causation_id` absent.
- **`created_at` uses explicit UTC, not the library's `datetime_now_with_tzinfo()`.** That honours `TZINFO_TOPIC`, and the timestamp on a permanent log record should not be reconfigurable by an environment variable set for unrelated reasons. It is stamped per command, not per flow: an automation's command is a later unit of work than the trigger that caused it.
- **This is not a substitute for `traceparent`, and does not replace it.** They differ in lifetime (permanent versus the collector's retention window), in availability (always versus off unless an exporter is configured — every test env runs a no-op tracer), and in granularity (`causation_id` is a stored event's id, so it cannot be derived from a span id). Keep both, and make them **joinable** via the span attribute described under *Observability*.
- **Metadata is not queryable and is not part of the append condition.** `DcbQueryItem` is `types + tags` only. Any dedup or idempotency keyed on metadata can only ever be read-then-write, with a race window. The DCB-native way to make a command idempotent is a `command:<key>` tag inside `consistency_boundary()`, not a metadata lookup.
- **Adding a key later — `source`, a tenant id — is a one-line change in `metadata.py` and nowhere else.** If a proposed key needs edits in a slice, it is in the wrong place. `principal_id`/`principal_type` were added exactly that way.

## Authentication and authorisation

A board's actors are not decoration: each slice's **screen** element names the lane that may
call it, and a route that ignores its lane lets any caller drive any command. Add this the
first time a project needs it; a project whose board has one anonymous public surface and
nothing else legitimately has no `auth.py`.

- **`src/snake_case({ProjectName})/shared/auth.py` is shared runtime, written once**, like
  `metadata.py` — but unlike it there is no reference file to copy, because its contents are
  dictated by the board's actor lanes and differ per project. What follows is the shape, not
  a source to transcribe. Like every shared module, it is re-exported from
  `shared/__init__.py`, and routes import their `require_*` dependency from
  `snake_case({ProjectName}).shared`.
- **Derive the rules from the slices, not from guesswork.** Read the screen lane off each
  `.build-kit/.slices/{context}/*/slice.json` and write the route/actor table down before
  writing any dependency. A rule that does not trace back to a lane is a rule the business
  never asked for.
- **One `Principal` model, one `parse_token`, several `require_*` dependencies.**
  `parse_token` is the **entire swap surface**: a fake token today, JWT signature
  verification against a JWKS endpoint later, with no route, test, or dependency changing.
  Keep everything else — the model, the dependencies, the route wiring — ignorant of the
  credential's format.
- **`principal_id`, not `user_id`, and a `principal_type` beside it.** Machine callers are
  normal — a webhook posted by an upstream system has no person behind it, and an event
  log that says otherwise is permanently wrong. OAuth2 standardises no principal-type
  claim (RFC 6749 distinguishes *grants*; Azure AD, Cognito, Google Cloud IAM and Keycloak
  each invented their own), so a project-level `user`/`service` enum is the normal thing to
  have. Two keys rather than one composite `user:...` string keeps both queryable in the
  `jsonb` column without substring matching.
- **The auth dependency must be an `async def` *generator*.** This is the trap. A sync `def`
  dependency runs in the threadpool on a **copied** context, so a contextvar set there never
  reaches the route — and nothing fails: the request still answers 201 and the events are
  simply recorded with no principal, silently and unrecoverably. The `with
  set_metadata(...): yield principal` form also restores the context on the way
  out, which a plain `async def` returning a value cannot. Same class of mistake as
  `BaseHTTPMiddleware` under *Event metadata*, and it deserves the same standing regression
  test: assert on the **recorded event's** metadata, not on the response code.
- **Wire rules through the decorator's `dependencies=[...]`, not a handler parameter.** The
  check completes inside the dependency, so the handler never needs the `Principal` back —
  and a route body that never sees it cannot start branching on it. One line per route, no
  slice changes.
- **An ownership rule declares the path parameter itself, alias included.** A dependency
  that takes `student_id: Annotated[str, Path(alias="studentId")]` has it resolved from the
  path by FastAPI and hands it in, so one dependency serves every
  `/students/{studentId}/...` route. **Never drop the alias:** a bare `student_id: str` no
  longer matches the path, so FastAPI reads it from the query string instead, and a caller
  who appends `?student_id=<their own id>` passes the check for somebody else's account.
  Comparing it to the token's id is what stops a student acting on somebody else's account —
  the case that is easy to forget precisely because the happy path looks identical.
- **`HTTPBearer(auto_error=False)`, always.** Left to itself it answers a *missing*
  `Authorization` header with **403**, which tells an anonymous caller they were identified
  and refused, and omits the `WWW-Authenticate` challenge RFC 7235 requires. Take the
  `None` and raise the 401 yourself. Keep the split honest throughout: **401 = not
  identified** (missing or malformed credential), **403 = identified and refused**.
- **An automation's events carry no principal, deliberately.** A projection thread has no
  request and no caller, so there is nothing to record; `causation_id` already leads a
  reader back to the authenticated event that triggered it. Inventing a `system` principal
  would assert an authentication that never took place. Assert the *absence* in a test, so
  a later "helpful" copy of the trigger's principal is caught.
- **Don't add a policy engine for this.** Casbin, Oso and OPA earn their keep when roles
  multiply beyond the board's lanes, when policy must change without a redeploy, when there
  is multi-tenancy or permission inheritance, or when authorisation decisions need their own
  audit log distinct from the event log. Short of that they move policy out of reach of
  ruff, pyrefly and pydoclint, cost a full lock-file regeneration (see *Regenerating lock
  files*), and still leave the ownership rule written by hand.
- **Every route gets two tests beyond its happy path**: a 401 with no token and a 403 as the
  wrong actor. For a destructive command, seed the state that would have made it *succeed*,
  so the test proves the rule refused it rather than the precondition. `/livez` and
  `/readyz` stay unauthenticated — a probe that needs a credential is a probe that reports
  the credential's health.
- **`docs/openapi.json` is the check that the wiring took.** Every guarded route should show
  `security: [{"HTTPBearer": []}]` and the probes none. It is regenerated by the pre-commit
  hook, never hand-edited.

## Test layout

- **No `__init__.py` under `tests/`.** Pytest doesn't need it; adding them is unwanted clutter. The consequence is that test modules are imported by basename, and a slice contributes `test_snake_case({SliceName}).py` to *both* `tests/acceptance/` and `tests/integration/` — so any single collection spanning both suites aborts with `import file mismatch`. That is the second reason a suite is run by its own `run` script and never by a bare `pytest` (see *Tooling*), and it is not a defect to "fix" by adding package markers.
- **`@pytest.fixture`** — no parentheses (`PT001`).
- **`tests/acceptance/`** — for `Slice`-based slices (state-change, on-demand view), given/when/then tests using `eventsourcing.dcb.gwt`. For `Projection`-based slices (automation, materialized view), GWT cannot drive a `Projection`: construct the view and projection directly and call `process_event` yourself — no `DcbApplication`, no runner, no background thread.
- **`tests/integration/`** — API-level tests using `fastapi.testclient.TestClient` against the real `create_app()`, via the shared `client` fixture in `tests/integration/conftest.py`. Never build a local `FastAPI()`: testing the real app is what catches route-prefix collisions between slices.
- **`tests/unit/`** and **`tests/documentation/`** — reserved for their respective purposes. Add real tests as soon as there's non-trivial logic to cover (a `Slice`'s `_tags()`, a validation branch, a runnable doctest); a placeholder test is only a stopgap for a suite that's genuinely empty so far, never a step to perform on principle.
- **`with TestClient(app) as client:`, not a bare `TestClient(app)`,** whenever the app defines a `lifespan`. The `with` block is what drives the lifespan context manager; without it the state the lifespan yields never exists and every route raises `AttributeError` on `request.state.dcb_app`.
- **Never `time.sleep` to wait for a background thread.** `TrackingRecorder.wait(context_name, notification_id, timeout)` exists for this — call it on the **view**, never on a runner (the supervisor may already have replaced it). It blocks the calling thread, not the event loop — safe to call from a sync test against an async app.
- **Integration tests need `httpx2`** in the `integration` dependency group and a matching `integration-tests` hatch env.

## First-time project setup

Before the first build skill runs in a new project, check whether the files below exist. If not, create them in this order before proceeding with the skill — the build skills themselves assume all of this is already in place. Every build skill's **Step 0** re-checks this list, so a project that was set up incompletely is repaired at the next slice rather than carried forward.

The shared runtime and the entrypoints are these modules under `src/snake_case({ProjectName})/`:

| Module | Created |
|---|---|
| `__init__.py` | setup |
| `context/__init__.py` | setup |
| `shared/__init__.py` | setup |
| `shared/api.py` | setup |
| `shared/command.py` | setup |
| `shared/metadata.py` | setup |
| `shared/telemetry.py` | setup |
| `shared/application.py` | setup |
| `shared/view.py` | setup |
| `main.py` | setup |
| `worker.py` | setup |
| `projection.py` | the first time a projection slice is built (see *Projection runners*) |
| `health.py` | the first time a slice registers a **supervisor** (see *Supervising projections*) |
| `shared/auth.py` | the first time a slice's screen names an **actor** to enforce (see *Authentication and authorisation*) |

Each is written **once** per project and is never a per-slice artefact. The last three are deferred to first use, because each is dead code until the board asks for it — but Step 0 still checks for them, and a slice that finds one missing creates it before the slice, not alongside it.

`health.py` holds the `/livez` and `/readyz` routes, and the slice that registers the **first** supervisor adds it, whatever that slice's type. The routes have nothing to report until a supervisor exists, and a supervisor without them is a projection that can die unobserved. See *Supervising projections* → *The `/livez` and `/readyz` routes*.

**Shared modules import each other by module path; everything else imports from `shared`.** Inside `shared/`, import a sibling as `from snake_case({ProjectName}).shared.metadata import ...`, in any direction that makes no cycle, and never from `snake_case({ProjectName}).shared` itself: such an import fails or works depending on the order of the re-exports. Everything outside `shared/` (the entrypoints, `projection.py`, the slices and the tests) imports from `snake_case({ProjectName}).shared`.

1. **Resolve every `TODO` placeholder in `pyproject.toml`.** `grep -n TODO pyproject.toml` to find them all: `[project] name`, `description`, `authors`; `packages = ["src/TODO"]` and `version-file = "src/TODO/_version.py"`; `[tool.coverage.paths] source`/`omit`; `[tool.ruff] exclude`; `[tool.ruff.lint.isort] known-first-party`; `pyrefly check src/TODO`; `[tool.importlinter] root_package` and the contracts' `modules`, `protected_modules`, `allowed_importers`, `containers`, `source_modules`, `forbidden_modules` and `ancestors`; `[tool.fastapi] entrypoint` and the `openapi` script's `TODO.main`; and the four `--cov=TODO` occurrences in the `unit-tests`/`acceptance-tests`/`integration-tests`/`documentation-tests` scripts. Never create `src/snake_case({ProjectName})/_version.py` by hand — `hatch-vcs` generates it at build time and it's gitignored.
2. **Create `src/snake_case({ProjectName})/__init__.py` and `src/snake_case({ProjectName})/context/__init__.py`** — each a copyright header plus a one-line module docstring, naming the package and saying that it holds the bounded contexts. The layers contract names `context`, so it exists before the first context does.
3. **Create `src/snake_case({ProjectName})/shared/api.py`** — the base of every request and response body, which gives each field its camelCase name in the API, and the name of the position header that commands and views share. See *API names* below.
   ```python
   from pydantic import BaseModel, ConfigDict
   from pydantic.alias_generators import to_camel

   POSITION_HEADER = "X-Sequence-Position"


   class ApiModel(BaseModel):
       """A body with camelCase names in JSON and snake_case names in Python."""

       model_config = ConfigDict(
           alias_generator=to_camel,
           validate_by_name=True,
           validate_by_alias=True,
       )
   ```
4. **Create `src/snake_case({ProjectName})/shared/command.py`** — what every command route declares in the OpenAPI spec. State-change slices subclass the library's `eventsourcing.pydantic.CommandSlice` directly, so there is no base class here. See *Command outcomes* below.
   ```python
   from typing import Any

   from fastapi import status

   from snake_case({ProjectName}).shared.api import POSITION_HEADER

   COMMAND_RESPONSES: dict[int | str, dict[str, Any]] = {
       status.HTTP_201_CREATED: {
           "headers": {
               POSITION_HEADER: {
                   "description": (
                       "The sequence position of the last event the command recorded."
                   ),
                   "schema": {"type": "integer"},
               },
           },
       },
       status.HTTP_204_NO_CONTENT: {"description": "The command recorded nothing."},
   }
   ```
5. **Create `src/snake_case({ProjectName})/shared/metadata.py`** — copy it from **`.build-kit/references/metadata.md`**, which holds the whole module verbatim. Do not derive it from the *Event metadata* section below; that section is the rationale, the reference file is the source. Create it now, unconditionally, for the same reason as `telemetry.py`: it costs nothing, and a project that ships without a `correlation_id` cannot retrofit one onto events already written.
6. **Create `src/snake_case({ProjectName})/shared/telemetry.py`** — copy it from **`.build-kit/references/telemetry.md`**, which holds the whole module verbatim. Do not derive it from the *Observability* section above; that section is the rationale, the reference file is the source. Create it now, unconditionally: the dependencies are already declared, it costs nothing at runtime with no exporter configured, and a project that ships without it never acquires it later.
7. **Create `src/snake_case({ProjectName})/shared/application.py`** — the one process-wide application. Import `DcbApplication` from `eventsourcing.pydantic`, **not** the generic `GenericDcbApplication` from `eventsourcing.application` — the Pydantic module wires the `Transcoder` this project needs. The `do()` and `save()` overrides are written **here, once**, and are not per-slice edits; see *Command outcomes* and *Observability*.
   ```python
   from typing import TYPE_CHECKING, Any, overload

   from eventsourcing.pydantic import DcbApplication
   from fastapi import Request

   from snake_case({ProjectName}).shared.metadata import command_metadata
   from snake_case({ProjectName}).shared.telemetry import command_span, save_span

   if TYPE_CHECKING:
       from eventsourcing import TrackingInfo
       from eventsourcing.domain import (
           GenericCommandSlice,
           GenericPerspective,
           GenericQuerySlice,
       )
       from eventsourcing.pydantic import Decision


   class {ProjectName}App(DcbApplication):
       """The single, process-wide DCB application."""

       @overload
       def do(self, s: GenericCommandSlice[Decision]) -> int: ...

       @overload
       def do[TQuery: GenericQuerySlice[Any]](self, s: TQuery) -> TQuery: ...

       def do(
           self,
           s: GenericCommandSlice[Decision] | GenericQuerySlice[Any],
       ) -> int | GenericQuerySlice[Any]:
           """Run a slice inside its command metadata and span."""
           with command_metadata(), command_span(s):
               return super().do(s)

       def save(
           self,
           perspective: GenericPerspective[Decision] | None,
           tracking: TrackingInfo | None = None,
       ) -> int:
           """Append a perspective's events and tracking position inside a span."""
           with save_span(perspective, tracking):
               return super().save(perspective, tracking)


   def get_application(request: Request) -> {ProjectName}App:
       """Return the process-wide application from FastAPI request state."""
       return request.state.dcb_app
   ```
   The library's `do()` returns the position for a command slice, 0 when it recorded nothing, and the advanced slice for a query slice. The span wraps the **whole** of it, because `trigger_event` fires inside `execute()` and the trace context must still be in scope when the events are constructed *and* when they are appended. It appends through `self.save()`, so the save span nests inside. `command_metadata()` is **outermost**, so `command_span` can read the `correlation_id` off the context for its span attribute.
8. **Create `src/snake_case({ProjectName})/shared/view.py`** — the read side's counterpart to `command.py`: everything a view route needs to report the position it reflects. See *View positions* below for why each piece exists.
   ```python
   from typing import Annotated, Any

   from eventsourcing.persistence.common import AbstractTrackingRecorder  # noqa: TC002
   from fastapi import Header, Response, status

   from snake_case({ProjectName}).shared.api import POSITION_HEADER
   from snake_case({ProjectName}).shared.application import {ProjectName}App

   POSITION_AT_LEAST_HEADER = "X-Sequence-Position-AtLeast"

   PositionAtLeast = Annotated[
       int | None,
       Header(
           alias=POSITION_AT_LEAST_HEADER,
           ge=0,
           description="Answer only once the view has reached at least this position.",
       ),
   ]

   _POSITION_HEADER_SPEC: dict[str, Any] = {
       POSITION_HEADER: {
           "description": (
               "Position of the last event this view reflects. Absent "
               "when the view has processed nothing."
           ),
           "schema": {"type": "integer"},
       },
   }

   VIEW_RESPONSES: dict[int | str, dict[str, Any]] = {
       status.HTTP_200_OK: {"headers": _POSITION_HEADER_SPEC},
       status.HTTP_425_TOO_EARLY: {
           "description": f"The view has not reached {POSITION_AT_LEAST_HEADER}.",
           "headers": _POSITION_HEADER_SPEC,
       },
   }

   NOT_FOUND_RESPONSE: dict[str, Any] = {
       "description": "This view holds no such entity.",
       "headers": _POSITION_HEADER_SPEC,
   }


   def materialized_position(view: AbstractTrackingRecorder) -> int | None:
       """Return the position of the last event a materialized view processed."""
       return view.max_tracked_position({ProjectName}App.default_context_name)


   def is_behind(current: int | None, at_least: int | None) -> bool:
       """Return whether a caller's required position has not been reached."""
       if at_least is None:
           return False
       return current is None or current < at_least


   def view_headers(current: int | None) -> dict[str, str]:
       """Return the headers every view response carries, position included."""
       headers = {"Cache-Control": "no-store"}
       if current is not None:
           headers[POSITION_HEADER] = str(current)
       return headers


   def too_early(current: int | None) -> Response:
       """Return an empty 425 telling the caller the view has not caught up."""
       return Response(
           status_code=status.HTTP_425_TOO_EARLY,
           headers=view_headers(current),
       )
   ```
   `{ProjectName}App.default_context_name` is a **class** attribute, so `materialized_position` reads it without an application instance — which is what lets a materialized view's route keep depending on its view alone, with no `get_application`. Never re-declare that string in a route.
9. **Create `src/snake_case({ProjectName})/shared/__init__.py`** — the one import path for shared code outside `shared/`. It re-exports every public name of the modules above with a redundant alias, which tells ruff a re-export from an unused import. A public name added to a shared module gets its line here in the same commit.
   ```python
   from snake_case({ProjectName}).shared.api import (
       POSITION_HEADER as POSITION_HEADER,
       ApiModel as ApiModel,
   )
   from snake_case({ProjectName}).shared.application import (
       {ProjectName}App as {ProjectName}App,
       get_application as get_application,
   )
   from snake_case({ProjectName}).shared.command import (
       COMMAND_RESPONSES as COMMAND_RESPONSES,
   )
   from snake_case({ProjectName}).shared.metadata import (
       CAUSATION_ID_KEY as CAUSATION_ID_KEY,
       CORRELATION_ID_HEADER as CORRELATION_ID_HEADER,
       CORRELATION_ID_KEY as CORRELATION_ID_KEY,
       CREATED_AT_KEY as CREATED_AT_KEY,
       PRINCIPAL_ID_KEY as PRINCIPAL_ID_KEY,
       PRINCIPAL_TYPE_KEY as PRINCIPAL_TYPE_KEY,
       MetadataMiddleware as MetadataMiddleware,
       command_metadata as command_metadata,
       created_at as created_at,
       new_correlation_id as new_correlation_id,
       sanitise_correlation_id as sanitise_correlation_id,
   )
   from snake_case({ProjectName}).shared.telemetry import (
       TRACER_NAME as TRACER_NAME,
       command_span as command_span,
       configure_telemetry as configure_telemetry,
       consumer_span as consumer_span,
       instrument_app as instrument_app,
       instrument_recorder as instrument_recorder,
       save_span as save_span,
   )
   from snake_case({ProjectName}).shared.view import (
       NOT_FOUND_RESPONSE as NOT_FOUND_RESPONSE,
       POSITION_AT_LEAST_HEADER as POSITION_AT_LEAST_HEADER,
       VIEW_RESPONSES as VIEW_RESPONSES,
       PositionAtLeast as PositionAtLeast,
       is_behind as is_behind,
       materialized_position as materialized_position,
       too_early as too_early,
       view_headers as view_headers,
   )
   ```
10. **Create `src/snake_case({ProjectName})/main.py`** — a minimal bootstrap lifespan. Do **not** reach for `AsyncExitStack`/`ProjectionSupervisor` yet; that upgrade happens later, the first time a projection is added (see *Lifespan ownership* and *Supervising projections* below).
   ```python
   from collections.abc import AsyncIterator
   from contextlib import asynccontextmanager

   from fastapi import FastAPI

   from snake_case({ProjectName}).shared import (
       MetadataMiddleware,
       {ProjectName}App,
       configure_telemetry,
       instrument_app,
       instrument_recorder,
   )


   @asynccontextmanager
   async def lifespan(app: FastAPI) -> AsyncIterator[dict]:
       """Construct the process-wide application for the lifetime of the app."""
       with {ProjectName}App() as dcb_app:
           instrument_recorder(dcb_app)
           yield {"dcb_app": dcb_app}


   def create_app() -> FastAPI:
       """Build the FastAPI application, wiring in every slice's router."""
       configure_telemetry()
       app = FastAPI(lifespan=lifespan)
       instrument_app(app)
       app.add_middleware(MetadataMiddleware)
       return app
   ```
   Two orderings are load-bearing: `configure_telemetry()` comes **first** in `create_app()`, because `instrument_app` does nothing unless it finds the state that call sets; and `instrument_recorder(dcb_app)` comes **after** the application is constructed, because `recorder` is set in `__init__`. When the lifespan is later upgraded to an `AsyncExitStack`, `instrument_recorder(dcb_app)` moves to immediately after `stack.enter_context({ProjectName}App())`, on the same principle.

   Each slice's own build step adds its `include_router` line inside `create_app()` — that's the only per-slice edit to this file.
11. **Create `src/snake_case({ProjectName})/worker.py`** — the entrypoint that compose runs as the `worker` service, and that the import contracts name. There is no durable event processor yet, so it idles until stopped, which keeps the service from restarting in a loop.
   ```python
   import signal


   def main() -> None:
       """Wait until the orchestrator stops the process."""
       stop_signals = {signal.SIGINT, signal.SIGTERM}
       signal.pthread_sigmask(signal.SIG_BLOCK, stop_signals)
       signal.sigwait(stop_signals)


   if __name__ == "__main__":
       main()
   ```
12. **Create `tests/integration/conftest.py`** with the shared `client` fixture only — slice-specific fixtures (ids, seeded histories) belong in each slice's own test module, not here.
   ```python
   from collections.abc import Iterator

   import pytest
   from fastapi.testclient import TestClient

   from snake_case({ProjectName}).main import create_app


   @pytest.fixture
   def client() -> Iterator[TestClient]:
       """Run the app's lifespan and expose a TestClient bound to it."""
       with TestClient(create_app()) as client:
           yield client
   ```
13. **Create `tests/unit/test_metadata.py`** and **`tests/integration/test_metadata.py`** — both in `.build-kit/references/metadata.md`. The unit tests pin the pure functions and the seeding rules; the middleware needs the integration suite, because `httpx` lives in the `integration` dependency group and because the claim worth testing — that the contextvar reaches the *route handler* — needs a live ASGI stack to be worth anything.
14. **Create `tests/unit/test_telemetry.py`** — also in `.build-kit/references/telemetry.md`. These are real tests of real logic, not placeholders: they pin the no-op path, the idempotence of `instrument_recorder`, and that no wrapper swallows an exception. They must pass **without** `opentelemetry-sdk` installed, which is what proves the no-op path.
15. **Create `tests/unit/test_view.py`** — real tests too, and the cheapest place to pin the position contract, since `is_behind` and `view_headers` are pure functions. Cover every branch: no `at_least` given, `current is None`, `current < at_least`, `current == at_least`, `current > at_least`, and that `view_headers(None)` omits `X-Sequence-Position` while still carrying `Cache-Control`. The two `None` cases mean opposite things — "no precondition" versus "nothing processed yet" — and a test that only exercises one of them will not catch them being collapsed.

    Also assert that **every documented response declares `X-Sequence-Position`** — the 200 and 425 in `VIEW_RESPONSES`, plus `NOT_FOUND_RESPONSE` — and that `VIEW_RESPONSES` holds *only* those two status codes, so 404 stays opt-in for the views that genuinely have an absence case. This is not busywork over a constant: a header the routes send but the spec omits is invisible to every generated client, and **no request-level test can catch it**, because the response the route actually returns is correct. The omission is only visible in `docs/openapi.json`, which nothing else asserts on.
16. **Create `tests/unit/test_command.py`** — assert that `COMMAND_RESPONSES` declares `X-Sequence-Position`, an integer, on the 201. As for views, a header the routes send but the spec omits is invisible to every generated client, and no request-level test can catch it.
17. **Fill in the remaining `TODO` placeholders** in `README.md`, `mkdocs.yml`, and `docs/index.md` with the project's display name, in `compose.yaml` with its kebab-case name (`container_name`, `OTEL_SERVICE_NAME`, `POSTGRES_USER`, and the `pg_isready -U` user) and the `TODO_PERSISTENCE_MODULE` prefix with `{ProjectName}App`'s context name in upper case (the class name, `{PROJECTNAME}APP`, unless it sets `default_context_name`), and in the production `Dockerfile`'s `uvicorn --factory TODO.main:create_app` and in the `compose.yaml` `worker` service's `TODO.worker` with the package name. None of them block the checks, but resolve them as part of setup rather than leaving them for later.

Do not create placeholder tests as part of this setup — see *Test layout* below. None of `tests/unit/test_metadata.py`, `tests/integration/test_metadata.py`, `tests/unit/test_telemetry.py`, `tests/unit/test_view.py`, or `tests/unit/test_command.py` is one.

## Building a Slice

Every slice is built by a skill, never by hand; *Event-only slices* below are the one
exception. Fields, event names, command names and business rules come from `slice.json`.

At the start of every session, read `.build-kit/AGENTS.md` if it exists: it holds the
project's accumulated learnings. Record a new one with
`npx @eventmodelers/cli learn "<line>" --topic <topic>`, never by editing the file.

### Status

Who sets a slice's status depends on how the build started:

- **Queued task:** before anything else, claim the slice as the `update-slice-status` skill
  describes (`claim_slice`, not a plain status write), which sets it to `InProgress`. Set the
  final status with the same skill.
- **Run-loop build** (the task request names the slice to build): the loop has already set
  `InProgress`. Never call `update-slice-status`; record the outcome with
  `npx @eventmodelers/cli slice-status <status>`.

Finish with `Done`, or with `Waiting` for a state-change or state-view slice when handover is
on (see the `ui-contract` skill). A `Target status:` line in the task overrides both: use
exactly what it says.

### Which skill

Read the slice definition from `.build-kit/.slices/<contextName>/<folder>/slice.json`.
**A file holding only `id`, `title`, `status` and `sliceType` is a summary stub, not an
empty slice.** Run `/load-slice` with the slice's `sliceId` and read the file again before
concluding that a slice is empty.

Then route on `sliceType`:

| `sliceType` | Skill | Builds |
|---|---|---|
| `STATE_CHANGE` | `build-state-change` | A `CommandSlice` plus its `POST` route |
| `STATE_VIEW` | `build-state-view` | A read model plus its `GET` route |
| `AUTOMATION` | `build-automation` | A `Projection` that reacts to events by issuing a command |
| `TRANSLATION` | `build-automation` | Read `description` and `notes` first; build what they ask for, an automation if they don't say |
| `UNDEFINED` or missing | by content, first match | `processors` → `build-automation`; `readmodels` → `build-state-view`; `commands` → `build-state-change`; events only → *Event-only slices* |

`build-state-view` then splits again, inside the skill: on-demand (the default — replay a
`Slice` per request, no background thread) or materialized (a `Projection` kept up to date
by a runner). The skill's own Steps 3–7 dispatch to `references/on-demand.md` or
`references/materialized.md`; read exactly one.

Each skill begins with **Step 0 — Verify the shared runtime**, which re-checks the module
list in *First-time project setup* above. Do not skip it, even on a project that has
already shipped slices: the shared runtime is what a slice is built *on*, and a project
missing a piece of it will otherwise keep producing slices that quietly lack it.

### Event-only slices

A slice with `events` but no `commands`, `readmodels` or `processors` has no skill. Build it
like this:

1. Check the shared runtime as a skill's Step 0 would, and create what is missing.
2. Add each event's `Decision` class to
   `src/snake_case({ProjectName})/context/snake_case({Context})/events.py`, following the *Event
   pattern* in Step 2 of `build-state-change`. Add no slice folder and no route.
3. Run the `style` and `types` slice checks (there are no slice tests), commit, and finish as
   `Done`, or with the task's `Target status:`. Do not use `/request-feedback`: it would mark
   the slice `Blocked`.

### Ambiguity

**Default: make a reasonable assumption and build the slice.** If a detail is unclear or
missing (an example value, a field type, a status mapping, a referenced event that isn't
modeled yet), pick the most sensible reading of `slice.json`, its specifications and the
surrounding model, write the assumption as a one-line code comment, and build. Use
`/request-feedback` only when nothing runnable can be produced: it marks the slice
`Blocked`, which must mean "impossible without a human".

### Baseline gate

Before touching code, run `npx @eventmodelers/cli build-baseline check --scope backend` and
act on its verdict:

- `UNCHANGED`: nothing on the board changed since the last recorded build. Do not rebuild;
  run the slice checks and finish.
- `CHANGED`: it lists the elements that changed, were added or were removed. Diff
  `slice.json` against the code for exactly those and fix every difference.
- `NO_BASELINE` or `UNKNOWN`: do one full field-by-field diff of `slice.json` against the
  code. Never treat `UNKNOWN` as `UNCHANGED`.

After the slice checks pass and before committing, run
`npx @eventmodelers/cli build-baseline record --scope backend` and commit the
`ui-baseline.json` it writes into the slice's `.build-kit/.slices/<contextName>/<folder>/`
folder. If it cannot read the board, it prints `UNKNOWN` and writes nothing. Outside a
run-loop build, add `--slice <sliceId>` to both commands.

### Verify against slice.json

Every command field, event field and specification in `slice.json` must appear in the code,
and the code must have no field that `slice.json` lacks. Field names must match
`slice.json`: exactly as written in the API, and in snake_case in Python (`itemId` →
`item_id`; see *API names*). This also applies when a `Done` slice comes back as `Planned`:
diff it field by field instead of assuming it is already implemented.

### Slice checks

Run these for the slice you built:

```sh
hatch run style:check
hatch run types:check
hatch run architecture:check
hatch run acceptance-tests:run -- tests/acceptance/<context>/<slice> -q
hatch run integration-tests:run -- tests/integration/<context>/test_<slice>.py -q
```

Here `<context>` and `<slice>` are `snake_case({Context})` and `snake_case({SliceName})`, as
in the test paths the skills create, not the folder names under `.build-kit/.slices/`.

When they pass, commit with `feat: [Slice Name]`. `git commit` then runs every hook in
`.pre-commit-config.yaml`, including the full suites and the `docs/openapi.json`
regeneration. If a hook rewrites files, stage them and commit again.

## pyeventsourcing DCB API quick reference

- The class is `DcbApplication` (lowercase `cb`), not `DCBApplication`.
- `Selector(types=[E], tags=[])` — `types` is a `Sequence`, not a set.
- `app.do(slice_instance)` — pass an **instance**, not the class; `do()` internally calls `slice.execute()` with no arguments, so command arguments must live on `self`.
- **`@event` handlers receive only the fields they declare.** The library inspects the handler's signature and passes only the matching kwargs — so `def _(self): ...` and `def _(self, order_id: str): ...` are both valid on the same event type. Declare only the fields the handler actually needs.
- **Selector tags ⊆ trigger tags.** Every tag a `consistency_boundary()` selector asks for must be present on the tags the emitting slice passes to `trigger_event(..., tags=...)`. If the selector's tags aren't a subset, the replay misses the event and the next command (or view) sees a history in which it never happened.
- **`Selector(types=[], tags=[])` is not "no boundary" — it is "fail if *any* event exists anywhere."** An empty selector is a DCB append condition over the whole store, so two writes for unrelated entities in the same test collide with `IntegrityError`. Always scope `types`/`tags` to the entity, including in test-only emitting slices.
- **`repository.save(slice_)` returns the `int` append position** — the same value `TrackingRecorder.wait` polls via `max_tracking_id`. Don't try to read it off `slice_.new_decisions`; `collect_events()` drains that list during `save()`.

### Application wiring

- **One `{ProjectName}App` per process**, created by the FastAPI lifespan in `src/snake_case({ProjectName})/main.py`; slices never subclass `DcbApplication`. Separate `DcbApplication()` instances each get their own in-memory store (`PERSISTENCE_MODULE` defaults to `eventsourcing.dcb.popo`), so per-slice applications silently cannot see each other's events — an event written through one endpoint would be invisible to the next.
- **The lifespan *yields* `{"dcb_app": app}`; `get_application` reads `request.state.dcb_app`.** Starlette merges the yielded mapping into the lifespan scope state and shallow-copies it into every request scope, so handlers can't clobber it. Do not assign to `app.state` — it is a different object that never receives lifespan state.
- **`DcbApplication` is a context manager.** Hold it with `with`, never `lru_cache` — the latter has no teardown hook, so `close()` (and, under Postgres, the connection-pool teardown) never runs.
- **Adding a slice touches `main.py` only** — one router import plus one `include_router` line, appended to the block. Registration order is load-bearing when a literal segment could be matched by another route's path parameter; see *API addressing* → *Never let a literal segment sit where a path parameter could match it*. `application.py` is never edited *by a slice*, because `do()` is generic over any `Slice`. (The one process-wide `do()` override is written once and is not a per-slice edit — see *Command outcomes* and *Observability*.)
- **Materialized views and automations use the shared application too.** They are *not* exempt. `ProjectionRunner` takes an application *class* and constructs its own instance, so it is unusable here — see *Projection runners* below for what to use instead.

### API names

The public API uses `slice.json`'s camelCase names; Python uses snake_case. Request bodies, responses, path and query parameters, and so `docs/openapi.json`, spell each name as `slice.json` does. Python code, slices, boundary tags and event `Decision` classes stay snake_case.

- **Every request and response model subclasses `ApiModel`** from `snake_case({ProjectName}).shared`, nested ones included, never `BaseModel` directly. It puts `event_ids` on the wire as `eventIds`. Routes and tests still construct models with Python names; the same setting accepts a snake_case request body too, though the spec never shows those names. pyrefly does not report a missing or misspelled argument to these constructors, so only a test that runs the route catches one.
- **Set `Field(alias=…)` wherever `to_camel(python_name)` differs from the `slice.json` name.** `item_id` becomes `itemId` and `sku` stays `sku`, so a `slice.json` that says `itemID` needs `item_id: str = Field(alias="itemID")`, and one that says `SKU` needs the same. Digits can surprise too: `is_2fa_enabled` becomes `is2FaEnabled`.
- **Path and query parameters declare their alias.** The path template holds the `slice.json` name and the handler keeps snake_case: `"/licences/{licenceId}/cancel"` with `licence_id: Annotated[str, Path(alias="licenceId")]`, and `check_in: Annotated[date, Query(alias="checkIn")]` for a query parameter. A one-word name such as `guests` needs no alias. **A dependency that reads the same parameter declares the same alias**; without it, FastAPI reads a query parameter instead.
- **Event `Decision` classes get no aliases, nor do types nested in them.** They are stored data, not the public API, and aliasing them would change what the event store writes.
- **Integration tests send and assert camelCase keys.** Acceptance tests never touch JSON.

### API addressing

**The URL names the business intention, never the slice.** A slice name is a build artefact; putting it in the path (`POST /admin-cancel-license/`, `GET /view-dog-profile/{id}`) publishes the internal structure as the public contract and frames every command as data editing. The address should point at what the caller wants to achieve, and a query's address at the situation it describes.

**The entity segment comes from the consistency boundary.** The slice already names the entity and its id when it picks `_tags()` — reuse that decision rather than making a second one:

```
tags = [f"licence:{licence_id}"]   ->   /licences/{licenceId}/...
```

That is what makes an address checkable: a route whose entity segment disagrees with the slice's boundary tag is a bug, not a style preference.

**A command's URL carries the domain's own verb; a view's carries a noun.** That asymmetry is deliberate. `POST` says only "something happened here"; the action has to be named somewhere, and the domain already named it on the board (`Subscribe Student`, `Change Course Capacity`). Nominalising that back into a noun-phrase resource (`/subscriptions`, `/capacity-changes`) invents a collection nobody models, and re-frames a decision the business makes as a row a client inserts. `GET`, by contrast, *is* the verb — a view path that repeats it (`/list-catalogue`) says the same thing twice.

| Case | Path |
|------|------|
| Command on an existing entity | `POST /{entities}/{entityId}/{action}` — `POST /licences/{licenceId}/cancel` |
| Command that creates the entity | `POST /{entities}/{action}` — `POST /users/register` |
| Global boundary (`tags=[]`) | `POST /{entities}/{action}` on the command's subject; if no subject can be named, `POST /{action}` at root — justify it in the docstring, same rule as the empty selector |
| Two-entity boundary (rare) | Nest under the entity the command *mutates*; the other stays in the body |
| Single-entity view | `GET /{entities}/{entityId}/{situation}` — `GET /dogs/{dogId}/profile` |
| Collection / search view | `GET /{situation-plural}?params` — `GET /available-stays?from=…&to=…` |
| Inbound webhook (external event) | `POST /webhooks/{external-event}` — `POST /webhooks/student-registered` |

- **`{entities}`** — the boundary tag's kind, pluralised, kebab-case.
- **`{action}`** — the command's own name with the noun the path already carries **dropped**, the verb kept, and the command's *object* appended when it has one. The entity is in the path; repeating it is noise.
  ```
  AdminCancelLicence  + /licences/{licenceId}/  ->  cancel
  ChangeCourseCapacity + /courses/{courseId}/   ->  change-capacity
  SubscribeStudent     + /students/{studentId}/ ->  subscribe-to-course   (object: course)
  RegisterCourse       + /courses/              ->  register
  ```
  Keep a qualifier when dropping it would collide: if both `AdminCancelLicence` and `CustomerCancelLicence` exist, they are `admin-cancel` and `customer-cancel`, not two routes called `cancel`. Imperative verb, never a gerund or a noun — `cancel`, not `cancelling` or `cancellation`.
- **A creating command keeps its id in the body.** `POST /courses/register` carries `courseId` as body data even when the client supplies it, because an id for a thing that does not exist yet is not an address. This is the one case where the id is *not* lifted to a path parameter.
- **`{situation}`** — what the reader is looking at, not what the projection is called: `profile`, `itinerary`, `upcoming-arrivals`, `cancellation-context`. `ViewDogProfile` is the slice; `profile` is the situation.
- **`{external-event}`** — the *external* event's own name, **past participle**, kebab-case: `student-registered`, `payment-settled`. Not an imperative. Read the board before choosing it: an automation slice fed from outside has an external event upstream of the automation and a command *downstream* of it, so the thing crossing the wire is the event, and the command is ours to issue afterwards. `POST /students/register` states the opposite — that the caller is instructing us and that we may decline — when in fact the upstream system has already decided and our only honest answers are "recorded" and "retry me". The endpoint's behaviour has to agree: a redelivery is absorbed, because a sender's retry is not a second registration.
- **The OpenAPI tag names the entity, never the slice** — `tags=["{entities}"]` on the router, reusing the same pluralised, kebab-case entity kind as the path's `{entities}` segment. A tag is the only grouping a reader of `/docs` or a generated client gets, so one tag per slice groups nothing: it renders as a flat list of one-endpoint sections in build order. Tagging by entity puts every command and every view over a course under `courses`, whichever slice built it.
  - Every **command** path starts with `{entities}`, so for commands the tag is exactly the first path segment — including the creating ones: `POST /courses/register` is tagged `courses`.
  - A **collection view** sits at the root, so its tag is *not* its first segment. Take what the collection is **of**: `GET /course-catalogue` is tagged `courses`.
  - A genuinely global boundary (`tags=[]`) still has a subject; tag it with that. If no entity can be named, the slice is probably mis-scoped.
  - **An inbound webhook is tagged `webhooks`, not by its entity** — the one deliberate exception. `/webhooks/` is an operational boundary rather than a naming one: these are the paths an external retry loop hammers, that need signature verification and at-least-once tolerance, and that no first-party client should ever call. Filing `student-registered` under `students` puts it in the group a student-facing client browses and implies it is theirs to call.
- **The slice name still has to be traceable, so it lives in `operation_id`** — an explicit `operation_id="snake_case({SliceName})"` on the route. That, not the tag, is what links an endpoint back to the slice that built it in the generated spec.
- **The full path goes on the decorator; the router carries no `prefix`.** One greppable path string per slice, no path parameters hidden in a prefix, and no trailing-slash wart.
- **The entity id is a path parameter, not a body field**, whenever the command is nested under an *existing* entity. Drop it from the request model and pass it alongside: `{SliceName}Slice(licence_id=licence_id, **body.model_dump())`. A creating command is the exception noted above.
- **Operational routes are exempt from the entity scheme, but not from tagging.** `/livez`, `/readyz` and anything like them are infrastructure, not domain — leave the path flat and tag them `infrastructure`, so `/docs` and generated clients group them apart from the domain surface rather than scattering them untagged.

**Never let a literal segment sit where a path parameter could match it.** Starlette walks the route table in registration order and serves the **first full match**, so `GET /courses/{courseId}` registered before `GET /courses/catalogue` swallows every catalogue request and answers it from the *detail* handler with `course_id="catalogue"` — a 404 from the wrong route, with no warning at import time and no error in the log. Nothing in this kit enforces an ordering, and `include_router` lines are appended per slice, so the safe order today is an accident of build order rather than a property anyone maintains.

- **Prefer addresses that cannot collide over an ordering you have to remember.** This is why a collection view keeps a root-level address — `GET /course-catalogue`, never `GET /courses/catalogue`. It leaves `/courses/{courseId}` free forever, and costs nothing.
- The command scheme is already safe by construction: a command path always ends in `{action}`, a literal, and never bottoms out at a bare `POST /{entities}/{entityId}`. `POST /courses/register` and `POST /courses/{courseId}/change-capacity` differ in segment count and cannot shadow each other.
- If a literal and a parameterised sibling ever genuinely must coexist, register the **literal first** and leave a comment at both `include_router` lines saying the order is load-bearing. Prefer redesigning the address instead.
- **`grep` the committed spec before choosing a path** — see *The OpenAPI spec is the source of truth*. A shadowed route is invisible there (both paths appear, correctly), so the spec catches duplicates but **not** shadowing. That check is yours to make.

### The OpenAPI spec is the source of truth

Addresses now take per-slice judgement, so nothing guarantees a rebuild lands on the same URL. `docs/openapi.json` is the record that closes that gap: it is generated from the real `create_app()`, committed, and regenerated by the `hatch-docs-openapi` pre-commit hook on every change. A renamed or colliding endpoint shows up as a diff in a file under review rather than as a silent break.

- **Read it before choosing a path.** `grep` the spec for the path you intend to use; if it is taken, the slice needs a different action verb (or you have mis-identified the entity). Check for *shadowing* too, not just exact duplicates: a new parameterised path that could match an existing literal one is a break the spec cannot show you.
- **Never hand-edit it.** Change the route, run `hatch run docs:openapi`, stage the result.
- It does not exist until the first slice with a route is built — that is expected, not a setup step you missed.

### Command outcomes

A command route answers with the ids of the events it recorded and the position they were appended at. Neither survives the library's own `do()`: `repository.save()` returns the `int` position and `do()` drops it, while `save()` internally calls `collect_events()`, which drains `new_decisions`. Both must be captured *between* `execute()` and `save()`.

- **`src/snake_case({ProjectName})/shared/command.py` is shared runtime, written once at *First-time project setup*** — never per-slice, and created before the slice if a project turns out to be missing it. Same rule as `telemetry.py` and `projection.py`. It holds `CommandOutcome` (a `NamedTuple` of `event_ids: tuple[UUID, ...]` and `position: int | None`), `CommandSlice`, and the `CommandResponse` body model, whose fields a caller reads as `eventIds` and `position`.
- **`CommandSlice` is the base class for every state-change slice**; on-demand view slices stay on plain `Slice`. This is the only thing distinguishing the two kinds — the library gives them the same base — and it is what lets `do()` tell a command apart from a view replay.
- **`CommandSlice.outcome` defaults to an empty outcome, not `None`.** A route then reads `outcome.position` without narrowing an optional first. It is a class attribute shared by every subclass, which is why both fields are immutable and `event_ids` is a tuple.
- **The outcome rides on the slice, so `do()` keeps its `-> TSlice` signature.** Returning a union would break the base class contract and every on-demand view route, which depend on `do()` handing the perspective back.
- **`position` is the append position — the last event of the batch.** It is the value `TrackingRecorder.wait(context_name, notification_id, timeout)` polls, which is what makes read-your-writes possible for a caller.
- **A successful command answers 201, never 200.** Every command that succeeds appends events to the log, so the response *is* a creation — the verb in the slice name is beside the point (`UnsubscribeStudent` creates a `StudentUnsubscribed` event just as `RegisterCourse` creates a `CourseRegistered` one). Uniform status means a client never has to know which command it called to know what success looks like.
- **Nothing recorded means HTTP 204.** `do()` skips `save()` when `new_decisions` is empty, so there is no position to report. Unreachable through the API while every slice either emits or raises — cover it with a unit test that drives a silent `CommandSlice` directly.
- **An inbound webhook answers 202, not 201 — the one exception, and it is about who did the work.** A webhook route records the *external* event; the command the domain actually runs is issued later by the automation that follows it, so at the moment the response goes out the thing the sender named has not happened yet. 201 would claim it had. 202 says "recorded, and I will act on it", which is both true and what a webhook sender expects. The 204 branch is unchanged, and so is the body — the caller still gets a `position` and still polls the view with `X-Position-AtLeast`, which is the only way it can find out when the automation has caught up. Do not generalise this to ordinary command routes: their work *is* done when they answer.

### View positions

A command answers with the position its events landed at; a view answers with the position it *reflects*. Together those two numbers are what make read-your-writes checkable: a caller keeps the `position` from its 201 and polls the view until the view has reached it. Without this, a client that has just written cannot tell a stale read from a settled one, and — for a materialized view — cannot tell staleness from the entity genuinely not existing, because both read as 404.

The polling is the **client's** job, on whatever interval it likes. The server answers immediately, every time.

**Two position sources, both already provided by the library.** Neither needs new plumbing on the slice:

| View kind | Current position |
|---|---|
| On-demand (`Slice` replay) | `view.last_known_position`, set by `repository.advance()` inside `do()` |
| Materialized (`TrackingRecorder`) | `materialized_position(view)` — i.e. `view.max_tracking_id(context_name)` |

- **`last_known_position` is the store head, not the boundary's last event.** `advance()` assigns it `read_response.head`, and with no `limit` both backends compute that as the global maximum position (`InMemoryDcbRecorder` returns `self.events[-1].position`; `postgres_tt` runs `SELECT MAX(id)`). That is what puts it on the same scale as a command's `position` — and it means **an on-demand view is caught up by construction**, so its check always passes. Keep the check anyway: a client must not have to know which kind of view it is talking to in order to poll it.
- **Both are `int | None`, and `None` is not `0`.** For an on-demand view it means the store is empty; for a materialized one, that the projection has processed nothing yet. Undefined is not "at the beginning", so **omit `X-Current-Position` entirely** rather than sending a placeholder.
- **The precondition is checked *before* the 404.** Reversed, a caller polling for the entity it just created gets 404 on the first attempt and stops. Staleness outranks absence.
- **Not every view has a 404 to order against.** A *collection* view's absence is an empty collection at 200 — `/course-catalogue` over an empty store is a correct, complete answer, not a missing resource. Only a **single-entity** view has a genuine absence case, and only it raises the 404. Do not invent one to satisfy a template: an empty list that 404s tells a client the address is wrong when it is not. `VIEW_RESPONSES` therefore documents only 200 and 425; a single-entity route adds `responses={**VIEW_RESPONSES, status.HTTP_404_NOT_FOUND: NOT_FOUND_RESPONSE}`.
- **Every documented response declares the header, not just the 200.** `X-Current-Position` on the 425 is the whole reason a client can size its next poll, and on the 404 it is how a poller distinguishes "not there yet" from "not there" — but a header the route sends and the spec omits is invisible to every generated client. That is why `_POSITION_HEADER_SPEC` is declared once and shared by all three entries rather than inlined into the 200.
- **Never block in a route.** Do not reach for `view.wait()` here: it sleeps the *calling* thread, which in an `async def` route is the event loop, and even handed to a threadpool it pins one worker per waiting client. `wait()` is a test and lifespan tool. The route reports and returns.
- **Views send `Cache-Control: no-store`**, which `view_headers()` does for you. This is load-bearing rather than tidiness: the request header changes the *status* without changing the body, so it does not fragment a shared cache key the way a query parameter would. A cache that stored the 200 could otherwise replay it to a caller whose `X-Position-AtLeast` was never met.
- **The precondition travels in a header, not the address.** `X-Position-AtLeast` does not select a different resource — the representation is identical whatever the caller asks for; only the server's willingness to answer changes. That is a conditional request, in the same family as `If-None-Match`. The *API addressing* rules above are therefore untouched by this.
- **Route handlers still add no telemetry.** Unchanged: the HTTP span comes from `FastAPIInstrumentor` and the command span from `do()`.

### Projection runners

Runners are **threads in the API process**. This is not a design choice: the library ships no multiprocessing runner, and POPO subscriptions are strictly process-local (`POPOApplicationRecorder` keeps listeners as `threading.Event` objects in process memory). Cross-process subscription is possible only on Postgres via `LISTEN`/`NOTIFY`, and nothing implements it.

- **Never let a runner construct its own application.** `ProjectionRunner` calls `application_class(env=env)` internally, giving it a private store; under POPO that store is invisible to the routes writing through `{ProjectName}App`, so the view never updates and an automation never sees its trigger. Use `BaseProjectionRunner`, which takes an already-constructed `app`.
- **`BaseProjectionRunner.__exit__` unconditionally calls `self.app.close()`,** with no flag or hook to prevent it. `SharedAppProjectionRunner` in `src/snake_case({ProjectName})/projection.py` overrides `__exit__` wholesale to drop that one call. Under POPO `close()` is a no-op so the bug is invisible; on Postgres it closes a connection pool that **cannot be reopened** (`PoolClosed` on every later request).
- **That override reaches into four private attributes** (`_stop_thread`, `_subscription`, `_processing_thread`, `_thread_error`) of an alpha library. It lives in exactly one hand-written module so a version bump has one place to audit.
- **Write the upgrade tripwire in the same step as `projection.py`** — `tests/unit/test_projection.py`, asserting that exiting a runner does **not** close the shared application. Assert on the `close()` call itself (wrap `app.close` and check it was never invoked), not merely that the app still works: under POPO `close()` is a no-op, so a reintroduced close passes every behavioural check and only surfaces on Postgres, where the pool cannot reopen. A tripwire you have not seen fail is not a tripwire — add `self.app.close()` to the override, watch the test fail, then take it out again.
- **Constructing a runner starts it.** `__init__` subscribes at `gt=tracking_recorder.max_tracking_id(...)` and starts both threads; `__enter__` only enters the subscription. There is no deferred start.
- **Enter every runner before it can be exited.** `__exit__` exits the subscription, and a subscription that was never entered raises `ProgrammingError: Not already entered subscription context manager`. So whatever builds a runner enters it at once: the supervisor stores `factory().__enter__()`, both at start and on every restart, never the bare `factory()`.
- **A view owns a *second* connection pool, and nothing in the library closes it.** `create_view()` resolves its own `InfrastructureFactory` from the projection-scoped environment, so under Postgres it builds a `PostgresDatastore` entirely separate from the one `{ProjectName}App` holds. Give the abstract `{SliceName}View` a concrete no-op `close()` — not an abstract one, since the lifespan calls it without knowing which backend it built — override it on the Postgres implementation with `self.datastore.close()`, and register it in the lifespan as `stack.callback(view.close)` **before** `stack.enter_context(supervisor)`, so it runs after the supervisor has stopped every thread still writing through that pool. Under POPO the whole thing is a no-op, which is precisely why the leak survives every test suite.
- **The view is the stable identity, not the runner.** Restarts replace the runner but keep the view, so the view is what goes in lifespan state, what routes depend on, and what tests `wait()` on. Build it once with `create_view()`; `create_runner(app, view)` may be called repeatedly.
- **Lifespan ownership**: the application is entered **first** so it closes **last**; the supervisor is entered after it and torn down before it. Both are *sync* context managers — use `AsyncExitStack.enter_context`, not `enter_async_context`.

### Supervising projections

One unhandled exception in `process_event` **permanently kills** the processing thread — no retry, no restart — and the error stays hidden in `_thread_error` until the next `wait()`/`run_forever()`/`__exit__`. Left alone, that is a silently stale view.

- **One process-wide `ProjectionSupervisor`** owns a single watchdog thread over every registered projection. It probes with `run_forever(timeout=0)` (non-blocking; re-raises the stored error) and rebuilds dead runners via the registered factory.
- **A restart resumes where the dead runner stopped.** Tracking is committed atomically with each view mutation, so a fresh runner over the same view subscribes at `max_tracking_id` — no loss, no replay from zero.
- **Count restarts by position, not by count.** If `max_tracking_id` advanced since the last death the projection made progress, so reset the counter; unchanged means the same poison event, so increment. Without this, unrelated transient faults accumulate and eventually stop a healthy projection for good.
- **Past `max_restarts`, stop and report.** The runner stays dead and surfaces in `supervisor.failures()`, which both `/livez` and `/readyz` turn into a 503. A view frozen at a known position is honest; one that skipped an event is silently wrong forever.
- **Do not wrap `process_event` in a blanket `try/except`.** Swallowing an event and advancing past it diverges the view from the log permanently while health checks still report 200. Automations keep their targeted guard around the *command port* (`_fire`), where the lingering ledger entry is itself the signal — which only holds while entries linger for one reason, so `_fire` discards the entry when the command's own idempotency guard says the work already landed.
- **The watchdog is a thread, not an asyncio task,** because tearing a runner down makes two unbounded `Thread.join()` calls and may block on a dead database socket. On the event loop that would stall every request; on a thread it degrades one projection.
- **Health routes report; they never restart.** Recovery is the supervisor's job, so health checks stay free of side effects. Expose the watchdog's own liveness as `is_watching()` alongside `failures()` — a supervisor that has stopped watching is invisible to `failures()` by construction.

#### The `/livez` and `/readyz` routes

**The slice that registers the first supervisor also adds these routes** — whichever slice type it happens to be. A supervisor with no health surface is the failure it exists to prevent: past `max_restarts` the runner stays dead, and without this the process answers every request happily while the view sits frozen. If an earlier slice already added them, leave them exactly as they are.

**They are two routes, not one, because an orchestrator asks two questions with two different remedies.** A single probe answers both and so answers neither actionably.

| | `/livez` | `/readyz` |
|---|---|---|
| Event store unreachable | 200 | 503 — `event_store` |
| A projection's own store unreachable | 200 | 503 — `view:<name>` |
| Terminal projection failure (`supervisor.failures()`) | 503 | 503 — `<name>` |
| Watchdog thread dead | 503 | 200 |

- **`/livez` — "restart me."** Only unrecoverable in-process state: a runner past `max_restarts` (a fresh process rebuilds it from `max_tracking_id`, so a restart *is* the recovery), or a watchdog thread that has died (nothing will restart a projection from here on, and `failures()` stays empty through the rot because nothing is left to observe a death). It never touches any store.
- **`/readyz` — "drain me."** Whether this instance can serve correct traffic right now: the same terminal failures, plus a live round trip to the event store *and to every registered projection's store*. Restarting a replica does not bring a store back, and a restart loop across every replica during an outage is strictly worse than every replica sitting unready.
- **What makes `/livez`'s store-blindness honest is the remedy, not a startup handshake.** Do **not** add a reachability probe to the lifespan: a backend that cannot open its store already raises out of `{ProjectName}App()`, so a misconfigured URI fails startup without one, and the only thing a retry loop there buys is a boot-ordering window a container restart already provides. Liveness covers in-process rot a restart fixes; a dependency outage is not that, whenever it starts.
- **Probe every registered projection, not a named backend.** Each projection resolves its own infrastructure from a name-scoped environment, so each may hold a connection of its own — and two projections against the same database still get separate pools. Iterate `supervisor.tracking_recorders()` and call `materialized_position(recorder)` on each, deduplicating by `id(getattr(recorder, "datastore", recorder))` so recorders sharing a datastore are one round trip. A new projection is then covered by registering it, with no edit here.
- **Collect every failure into one 503 body rather than short-circuiting.** An operator reading it during an outage wants the whole list; naming one dependency and stopping reads as "only this one broke". Namespace the projection keys (`view:<name>`) so they cannot collide with the bare names `failures()` uses.
- **`head()` and `max_tracking_id()` returning `None` is success.** It means the store is reachable and has nothing yet. Only an exception means unreachable — the same `None`-guarding trap as in *Instrumentation*.
- **Close the response model's `status` field** (`HealthResponse`, an `ApiModel` like every response model) — `Literal["alive", "ready"]`, not `str`. An open string publishes no contract, so a typo in a return value breaks every generated client with nothing to catch it.
- **Projection lag is not a readiness condition.** Keep it an observable gauge (below); per-request staleness is already the read side's job via `X-Current-Position` / `X-Position-AtLeast` → 425. A lag threshold is a policy guess that flaps under write bursts and can pull every replica at once during a backlog.

Unlike a single `/healthz`, these no longer fit as closures in `create_app()`: give them their own `src/snake_case({ProjectName})/health.py` with a router, `include_router`'d last, exactly like a slice's.

```python
router = APIRouter(tags=["infrastructure"])


class HealthResponse(ApiModel):
    """Response body of a successful health probe."""

    status: Literal["alive", "ready"]


def get_supervisor(request: Request) -> ProjectionSupervisor:
    """Return the process-wide projection supervisor from FastAPI request state."""
    return request.state.projection_supervisor


@router.get("/livez", response_model=HealthResponse, operation_id="livez")
async def livez(
    supervisor: Annotated[ProjectionSupervisor, Depends(get_supervisor)],
) -> HealthResponse:
    """Report whether this process can still recover on its own."""
    # ... failures() -> 503, then is_watching() -> 503 ...


@router.get("/readyz", response_model=HealthResponse, operation_id="readyz")
def readyz(  # deliberately sync — see below
    app: Annotated[{ProjectName}App, Depends(get_application)],
    supervisor: Annotated[ProjectionSupervisor, Depends(get_supervisor)],
) -> HealthResponse:
    """Report whether this instance can serve correct traffic right now."""
    # ... failures() -> 503, then head() and every registered projection's
    # tracking recorder, each guarded, collected into one 503 ...
```

`request.state.projection_supervisor` is the key the lifespan yields — the route reads the supervisor, never a runner and never a view. `Request`, and any type used in a live `Annotated` parameter annotation, must be imported at runtime rather than under `TYPE_CHECKING`, or FastAPI mistakes `Request` for a query parameter and the route 422s; see *FastAPI / Pydantic gotchas*. Being operational routes they keep flat paths and are exempt from the addressing convention in *API addressing*.

**`readyz` is `def`, not `async def`, on purpose.** Every probe it makes is blocking socket I/O, and on the event loop a hung socket would stall every request in the process — the same reasoning that makes the watchdog a thread rather than a task. FastAPI runs a sync handler in the threadpool, so a hung probe degrades one worker instead. `livez` stays `async def`; it only reads in-memory state.

**Bound the probe, or the threadpool is no safer than the event loop.** An unreachable projection store makes this route *slow*, not instantaneous, and by a wider margin than it looks: `max_tracking_id` is wrapped in `@retry(max_attempts=10, wait=0.2)`, and each attempt blocks for the connection-pool checkout timeout — `POSTGRES_CONNECT_TIMEOUT`, which defaults to **30s**. The probe's worst case is therefore **that timeout times ten** — minutes at the default, seconds once the timeout is set low. The shape is what matters; the exact seconds depend on the deployment, so measure them there rather than trusting a number written here. A low timeout still names the dependency in the 503: shortening the probe costs no diagnostic value. Two things break at the default, not one:

- The container probe times out first, so the clean 503 naming the dependency is replaced by an opaque timeout naming nothing.
- Worse, an orchestrator polling every few seconds stacks probes that each pin a threadpool worker for minutes. The pool is finite (AnyIO defaults to 40), so a *dependency* outage becomes a *total* outage — the routes still serving correctly from the event store queue behind dead probes. That is precisely the failure the liveness/readiness split exists to prevent, reintroduced one layer down.

So set the connect timeout deliberately in deployment config and size the probe timeout above the resulting worst case. Raise them together or neither.

Register each view's lag as an observable gauge alongside it. That is the metric distinguishing "healthy" from "running but hopelessly behind", which `failures()` alone cannot tell you:

```python
head = app.recorder.head()
tracked = view.max_tracking_id(app.context_name)
if head is not None and tracked is not None:
    yield Observation(head - tracked, {"projection": "snake_case({SliceName})"})
```

**Both calls return `int | None`.** Before the projection has processed anything its lag is *undefined*, not zero — skip the observation rather than reporting a fake backlog the moment the process starts.

**Cover the 503 in `tests/integration/`.** A health route that has only ever been observed returning 200 is not known to work; this is the one path that matters, and it is unreachable through any other endpoint.

It is also unreachable through the app's *own* supervisor, and that is by design rather than an oversight: an automation guards its command port (`_fire`) precisely so a poison command never kills the processing thread, so no request sequence can drive the real wiring terminal. Don't try to defeat that guard. Instead:

1. Build a **second, entirely real** `ProjectionSupervisor` over its own application — real supervisor, real `SharedAppProjectionRunner`, real watchdog thread, real restart-counting. Nothing is mocked except the projection itself, whose `process_event` raises unconditionally.
2. Register it with `max_restarts=0` and `poll_interval=0.1`, so one genuine exception is enough to give up for good and the watchdog notices in a tenth of a second.
3. Append one triggering event, then wait for the watchdog. The poisoned view never inserts tracking, so it never advances — `pytest.raises(TimeoutError)` around `view.wait(..., notification_id=1, timeout=2)` is a blocking, non-busy way to hand it wall-clock time. Assert on `supervisor.failures()` before touching the route, so a failure here is distinguishable from a routing bug.
4. Substitute it for the app's own via `client.app_state["projection_supervisor"] = supervisor` — `app_state` is the same mutable dict the lifespan populates and the `client` fixture already reads, so the route under test is the genuine one from `main.py`, reading `request.state.projection_supervisor` exactly as in production.

Two things to be plain about in the test's own docstring: the 503 path never flows through the supervisor `main.py` constructs, and step 3 costs the full timeout (~2s) on every green run, because the timeout *is* the synchronisation.

### Projections (materialized views)

- **`Projection.topics` is a tuple of topic strings** (`get_topic(EventClass)`), not `Selector` instances. It filters what the subscription pulls before `process_event` is called.
- **`match` on `envelope.decision`, not `envelope`.** `envelope` is a `TaggedEvent[Decision]`; the payload is `envelope.decision`. Keep a `case _:` wildcard even though `topics` already filters — `match` is exhaustive-by-branch, not exhaustive-by-topics.
- **Every `process_event` branch must persist the tracking position** via `add_entry(..., tracking)` or `view.insert_tracking(tracking)`, whether or not the view changed. `wait()` polls `max_tracking_id`, which only advances when something records that `Tracking`; a branch that forgets it makes every later `wait()` hang until timeout.
- **Tracking uniqueness is enforced by the recorder**, not the projection — reusing a `Tracking` notification id raises `eventsourcing.persistence.IntegrityError` from `_assert_tracking_uniqueness`. Use strictly increasing ids across events in a test.
- **Set `Projection.name` explicitly.** It picks prefixed env vars and (for database-backed recorders) table names; the `__init_subclass__` default is the class's own `__name__`.

### Testing DCB code

- GWT test helpers: `given(*TaggedEvent).when(slice_instance).then(*TaggedEvent)`. `then` compares `TaggedEvent` instances, not classes.
- **`then(*expected)` only compares `.decision` and `.tags`** — it deliberately ignores the auto-generated `.uuid` field on each `TaggedEvent`. A raw `assert when.collected == [...]` does full dataclass equality *including* `.uuid` and spuriously fails even when decision/tags match. Always assert via `.then(...)`, not raw equality. If a test needs a field the slice generates itself (e.g. a timestamp), read it off `when.collected[0].decision.<field>` and feed it into the expected event.
- **`given`/`when` only drive `Slice` objects** — they dispatch through `@event`-decorated handlers on the object passed to `when()`. A `Projection` is driven by `process_event` instead, so test it by constructing the view and projection directly and calling `process_event(envelope, Tracking(context_name, notification_id))` yourself. No runner, no background thread.
- **Seed integration histories with `app.events.append(events=[...])`, not by driving other slices.** Passing raw `TaggedEvent`s keeps a slice's tests independent of other slices' validation rules, and permits histories a slice would legitimately refuse to emit. Omit `cb`/`after` to get an unconditional append (`DcbEventStore.append` builds a `DcbAppendCondition` only when one is given). Tags must still satisfy Selector tags ⊆ trigger tags, or the seeded events are silently invisible to the slice under test.
- **This applies to runner-driven suites too** (materialized views, automations), where it replaces the older test-only emitting `Slice`. Seed through the **shared `{ProjectName}App`** the runner subscribes to — not through `runner.app`, which only worked when runners owned a private store. Two further gains over a `Slice`-based seed: `append()` returns the `int` position to pass straight to `wait()`, and because the append is unconditional, repeated seeds into the same entity's tags all succeed — no `repository.advance()` replay, no `IntegrityError`, and no `execute()`-before-`save()` step.
- **Wait on the *view*, not the runner.** `TrackingRecorder.wait(context_name, notification_id, timeout)` takes an optional `interrupt`, so a test needs no runner reference: `view.wait(context_name=app.context_name, notification_id=position, timeout=5)`. This matches production, where the supervisor keeps runners private and only views reach routes. It raises `TimeoutError` on expiry. Automations still wait on `position + 1` to cover the command's own emitted event.
- **`TaggedEvent.metadata` and `.uuid` round-trip through the store**, so a seed can set `metadata={"correlation_id": ...}` and the projection reads it back off the envelope. Returning the seeded `TaggedEvent` (not just its `Decision`) is what lets a test assert an emitted event's `causation_id == str(seed.uuid)`.
- **Never write into a live runner's view from the test thread.** Calling `view.add_entry(entry, Tracking(app.context_name, position))` while a runner is subscribed races the subscription, which processes the same event and inserts the same `Tracking` — whichever write loses trips `IntegrityError` on the background thread, surfacing later out of `wait()` rather than at the call site. To simulate a crash, consume the position *before* any runner exists, then start one; that is also the faithful ordering, and why `drain()` runs before the runner is constructed.
- **`app.events.read()` returns an iterator of `TaggedEvent`s**, not an object with an `.envelopes` attribute. Iterate it directly to assert on recorded events.
- **Each seeded fact is a fixture, declared in the test signature** — not a helper called from the test body. Fixtures compose (a richer history depends on a simpler one), ids get their own fixtures so arrangement and request body share one value, and each returns its `Decision` so the test can assert against what it arranged. This also makes ordering structural: pytest resolves the graph before the body runs.
- **`repository.save()` is not a seeding API** — it takes a `Perspective` and derives an append condition from its `consistency_boundary()`/`last_known_position`. `app.events` is the `DcbEventStore`; that is the seeding primitive.
- **Reach the app under test via `client.app_state["dcb_app"]`**, not `client.app.state` — the latter is a `State()` built in `Starlette.__init__` that never receives lifespan state and raises `AttributeError`.
- **GWT refuses histories outside the consistency boundary.** Prior events on `given()` must carry tags overlapping the slice's `consistency_boundary()`, or `when()` raises `AssertionError("Consistency boundary wouldn't have selected: ...")`. This is deliberate — but it means cross-entity isolation ("another entity's events don't leak into this one") can't be proven at the acceptance level. That property belongs in the integration suite.

## Regenerating lock files

`requirements.txt` and `requirements/requirements-<env>.txt` are hatch-pip-compile
lock files, and they are committed. **Never** regenerate them by creating or syncing a
single environment (`hatch env create dev` and friends) — the envs share a
`pip-compile-constraint = "dev"`, so a partial regeneration leaves the rest of the lock
files pinned against a stale constraint hash. After **any** change to `dependencies`,
`[project.optional-dependencies]`, `[dependency-groups]`, or an env's `features` /
`extra-dependencies`, regenerate all of them together:

1. Remove the existing lock files:
   ```
   rm -rf requirements*
   ```
2. Remove all existing hatch environments:
   ```
   hatch env prune
   ```
3. Recreate every environment, which regenerates the lock files:
   ```
   hatch env show --json \
     | jq -r 'keys[] | select(startswith("hatch-") | not)' \
     | xargs -I{} sh -c 'hatch env create "{}"'
   ```

Commit the regenerated lock files alongside the `pyproject.toml` change that caused them.
