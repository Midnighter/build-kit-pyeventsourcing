# Project notes for Claude

Conventions and gotchas that apply to every file in this repo. Skills should describe **what** to build; this file records **how** to keep it committable.

Placeholders below follow the build skills: `{ProjectName}` is `[project] name` in `pyproject.toml`, and `snake_case({ProjectName})` is the single top-level package under `src/` — confirm it on disk rather than deriving it.

## Tooling

- **hatch** manages every Python environment. Never call `python`/`pip`/`pytest` directly — use `hatch run dev:<command>` or `hatch shell dev`. Each test suite has its own env: `unit-tests`, `acceptance-tests`, `integration-tests`, `documentation-tests`.
- **Run a suite as `hatch run <env>:run`.** Each of those four envs defines its own `run` script that runs that suite's directory with coverage. Running the whole set is four invocations, one per env; there is no single command that runs everything.
- **Narrow a run as `hatch run <env>:run -- <path>`**, for example `hatch run unit-tests:run -- tests/unit/test_view.py -q`. The path is relative to the project root. Any argument replaces the coverage flags; flags alone (`-- -x`) still run only that suite.
- **Arguments always follow `--`**, so hatch cannot mistake one for its own option.
- **Always go through `<env>:run`, never call `pytest` in a suite's env yourself.** `[tool.pytest.ini_options] testpaths = ["tests"]` is global, so a bare `pytest` collects **every** suite from inside a single suite's env — where the other suites' dependencies are absent, and where the duplicate basenames below collide. The `run` scripts narrow `testpaths` to their own suite.
- **pre-commit** runs on every commit. All hooks must pass; the list is authoritative in `.pre-commit-config.yaml`.
- **Commit each unit of work.** When a coherent chunk is done (a slice, a bug fix, a refactor), commit it. `git commit` triggers the pre-commit hooks, which is the intended way to catch header/docstring/style violations — don't rely on eyeballing the compliance rules below. If a hook rewrites files, stage the result and re-run until the commit succeeds.

## Pre-commit compliance rules

**A slice commit holds one slice and nothing else.** The `build-kit-commit-scope` hook checks every commit that touches a slice folder (`src/{package}/context/{context}/slice/{slice}/`): no file outside that slice, its tests and the shared files the skills edit; no change to `pyproject.toml`, the lock files or anything under `src/{package}/shared/`; and an acceptance test per specification. When it rejects a file as out of scope, unstage it and commit it separately. Missing shared runtime goes first, as a `chore:`. `npx @eventmodelers/cli run-checks` runs the same checks before you stage.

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
- **Pass `body.model_dump()` to a slice, never `model_dump(by_alias=True)`.** The first keys by the Python names a slice accepts, the second by the camelCase API names. See *API names*.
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
- **`application.py` gains exactly two written-once overrides: `do()` and `save()`.** These are the only exceptions to *"`application.py` is never edited"* — and they are written **once**, not per slice. Adding a slice never touches it. `do()` runs the library's `do()` inside `command_metadata()` and `command_span`, because `trigger_event` fires inside `execute()`. `save()` runs the library's `save()` inside `save_span`, which is what covers an automation's append: its processor calls `save()` and never `do()`.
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
- **Metadata is seeded centrally, at two places — three once a project has actors.** `MetadataMiddleware` puts a `correlation_id` in context per HTTP request; `{ProjectName}App.do` seeds `created_at` always, and `correlation_id` only when absent; and, in a project with `auth.py`, the auth dependency seeds the caller's `principal_id`/`principal_type` (see *Authentication and authorisation*). Each is the only place that knows its fact — the request, the unit of work, the caller. An automation's events get their `correlation_id` and `causation_id` from the library's `EventProcessor`, which takes both from the trigger; its policy runs the command inside `command_metadata()`, as `do()` would, because the processor saves the slice without `do()`. **Slices and routes never touch metadata** — a slice that reaches for it is a slice that will disagree with the next one.
- **`MetadataMiddleware` must be pure ASGI, not `BaseHTTPMiddleware`.** The latter runs the endpoint in a separate anyio task, so a contextvar set in its `dispatch` never reaches the route and the metadata silently arrives empty. This is the single most likely way to ship a `correlation_id` that is always freshly minted and never the client's.
- **A client-supplied `correlation_id` is sanitised, never trusted.** It lands in a `jsonb` column, the logs, and a response header, so bound it and reject control characters. Replace an unusable one outright rather than truncating: a stored id is then either exactly what the client sent or one we minted, never a mangled prefix of the two.
- **`causation_id` is derived locally, always, and is never accepted from a client.** The invariant it buys is that every `causation_id` resolves to an event id in our own log. That is also why a **root command carries no `causation_id` at all**: an HTTP command has no causing *event*, and minting an id that resolves to nothing would break exactly the invariant that justified rejecting the client's. A root is still unambiguous — `correlation_id` present, `causation_id` absent.
- **`created_at` uses explicit UTC, not the library's `datetime_now_with_tzinfo()`.** That honours `TZINFO_TOPIC`, and the timestamp on a permanent log record should not be reconfigurable by an environment variable set for unrelated reasons. It is stamped per command, not per flow: an automation's command is a later unit of work than the trigger that caused it.
- **This is not a substitute for `traceparent`, and does not replace it.** They differ in lifetime (permanent versus the collector's retention window), in availability (always versus off unless an exporter is configured — every test env runs a no-op tracer), and in granularity (`causation_id` is a stored event's id, so it cannot be derived from a span id). Keep both, and make them **joinable** via the span attribute described under *Observability*.
- **Metadata is not queryable and is not part of the append condition.** `DcbQueryItem` is `types + tags` only. Any dedup or idempotency keyed on metadata can only ever be read-then-write, with a race window. A command is idempotent through a tag inside `consistency_boundary()`, never a metadata lookup; see *Idempotency*.
- **Adding a key later — `source`, a tenant id — is a one-line change in `metadata.py` and nowhere else.** If a proposed key needs edits in a slice, it is in the wrong place. `principal_id`/`principal_type` were added exactly that way.

## Idempotency

Every command can be retried without recording twice: the client names the request with a key, the key becomes a tag on the command's events, and the slice's consistency boundary selects that tag. Slices and routes import all of it from `snake_case({ProjectName}).shared`.

`src/snake_case({ProjectName})/shared/idempotency.py` is shared runtime, written once at *First-time project setup*. The module and its tests are in **`.build-kit/references/idempotency.md`** — copy them from there rather than deriving them from the rules below, which say how a slice uses the module, not how it is written. Same repair rule as `telemetry.py`: a project missing it was set up incompletely, so create it and its wiring first and commit as a `chore:`.

- **Every command route requires the key** (a webhook derives its own, below). It takes `key: IdempotencyKey`, declares `status_code=status.HTTP_201_CREATED` and `responses=COMMAND_RESPONSES`, and returns `command_response(...)`. The dependency answers a missing or malformed key with 400, `install_idempotency()` echoes the key on every response, and both the required header and the echo reach the OpenAPI spec without anything more in the route.
- **Every command slice subclasses `IdempotentSlice`.** It calls `super().__init__(idempotency_key)`, adds `*self.key_tags()` to the tags of every event it records, and adds `*self.key_selectors()` to its consistency boundary. The key is a constructor argument because the decision depends on it, so a test passes it like any other.
- **Only `recorded_under_key()` identifies the original event.** An `@event` handler receives every event the boundary selects, and only its fields. On an existing entity, the event of the retried command therefore looks like any earlier one of its type. The base class notes the key's tag in each event's metadata, and the handler asks for it. The tag in the boundary is still what deduplicates; the metadata only tells the events apart.
- **`execute()` checks for a replay before any domain rule.** The rule that let the original through often refuses it now, as a full cart or an already cancelled licence does. Compare what the request carries with the earlier event's fields: if they differ, raise `IdempotencyKeyReused`, which answers 422 `idempotency_key_reused`; if they match, call `self.replay()` and return. Compare the entity's id too when the event records it.
- **A replay answers like the original.** `do()` returns 0 for it and `save()` overwrites `last_known_position` with that 0, so `replay()` keeps the position first. `command_response()` then answers as it did the first time, 201 or a webhook's 202, with that position, which is the store's head at the retry and so at or after the original. A creating command mints a new id on every request, so it compares every field but that one, and takes the id from the earlier event.
- **Once a principal is known, the tag is scoped to it.** With `principal_id` in the metadata context, as the auth dependency puts it there, the tag is `idempotency:{principal_id}:{key}`, so one caller's key never replays another's command. Without it, the tag is `idempotency:{key}`.
- **A concurrent duplicate fails the append condition.** Both requests read before either records, and the second `save()` raises `IntegrityError`. Running a fresh slice then replays the first, which `run_command()` does for every route; see *Command outcomes*.
- **A webhook derives its key.** The sender knows nothing of `Idempotency-Key`, so the route takes `key: Annotated[UUID, Depends(webhook_key("webhook-id"))]`, naming the header that holds the sender's delivery id. The key is derived from that id and the route's path, the id itself is never stored, and nothing is echoed. Renaming a webhook's path therefore forgets its earlier deliveries. The route declares `status_code=status.HTTP_202_ACCEPTED` and `responses=WEBHOOK_RESPONSES`, and returns `command_response(..., status_code=status.HTTP_202_ACCEPTED)`, for a redelivery too; see *Command outcomes*.
- **Automations need no key.** Their tracking position already deduplicates them, so the command slice of an automation stays a plain `CommandSlice`.
- **Given events in a test carry the tag twice**, among the tags and as `metadata={IDEMPOTENCY_TAG_KEY: "idempotency:<key>"}`. Without the metadata the slice takes the event for another command's.

A command on an existing entity, here one that may legitimately repeat. It verifies the cart's id with the event that opened the cart, and refuses with the `CartFull` of *Domain rejections*:

```python
MAX_ITEMS = 3


class AddItemSlice(IdempotentSlice):
    """
    Add an item to a cart that has room for it.

    The cart id is known when the event that opened the cart carries it.
    """

    def __init__(self, cart_id: UUID, sku: str, idempotency_key: UUID) -> None:
        super().__init__(idempotency_key)
        self.cart_id = cart_id
        self.sku = sku
        self.opened = False
        self.items = 0
        self.earlier: tuple[UUID, str] | None = None

    def consistency_boundary(self) -> list[Selector]:
        """Select the cart, its items and whatever this key recorded."""
        return [
            Selector(types=[CartOpened, ItemAdded], tags=[f"cart:{self.cart_id}"]),
            *self.key_selectors(),
        ]

    @event(CartOpened)
    def _(self, cart_id: UUID) -> None:
        # The key's selector also brings in events of other carts.
        if cart_id == self.cart_id:
            self.opened = True

    @event(ItemAdded)
    def _(self, cart_id: UUID, sku: str) -> None:
        self.items += 1
        if self.recorded_under_key():
            self.earlier = (cart_id, sku)

    def execute(self) -> None:
        """Replay a retry, and otherwise add the item."""
        if self.earlier is not None:
            if self.earlier != (self.cart_id, self.sku):
                raise IdempotencyKeyReused
            self.replay()
            return
        if not self.opened:
            raise NotFoundError
        if self.items >= MAX_ITEMS:
            raise CartFull
        self.trigger_event(
            ItemAdded,
            [f"cart:{self.cart_id}", *self.key_tags()],
            cart_id=self.cart_id,
            sku=self.sku,
        )


@router.post(
    "/carts/{cartId}/add-item",
    status_code=status.HTTP_201_CREATED,
    response_class=Response,  # No body, so the spec declares none.
    responses={
        **COMMAND_RESPONSES,
        status.HTTP_404_NOT_FOUND: {"description": "No such cart."},
        status.HTTP_409_CONFLICT: {
            **COMMAND_RESPONSES[status.HTTP_409_CONFLICT],
            "description": (
                f"{CartFull.problem_type} or {CommandConflictError.problem_type}"
            ),
        },
    },
    operation_id="add_item",
)
async def add_item(
    cart_id: Annotated[UUID, Path(alias="cartId")],
    body: AddItemRequest,
    key: IdempotencyKey,
    app: Annotated[{ProjectName}App, Depends(get_application)],
) -> Response:
    """Add an item to a cart."""
    try:
        recorded, slice_ = run_command(
            app,
            lambda: AddItemSlice(cart_id, body.sku, key),
        )
    except NotFoundError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND) from exc
    return command_response(recorded, slice_)
```

A creating command differs in three places: its handler keeps the original id (`self.cart_id = cart_id`) along with the compared fields, its route declares `response_model=` in place of `response_class=`, and it passes the body, read from the slice after `do()`:

```python
    recorded, slice_ = run_command(
        app,
        lambda: OpenCartSlice(uuid4(), body.owner, key),
    )
    return command_response(
        recorded,
        slice_,
        OpenCartResponse(cart_id=slice_.cart_id),
    )
```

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
- **An automation's events carry no principal, deliberately.** A processor's thread has no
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
- **`tests/acceptance/`** — for `CommandSlice` and `QuerySlice` slices (state-change, on-demand view), given/when/then tests using `eventsourcing.testing.slices`. For slices with a processor (automation, materialized view), GWT cannot drive a policy: construct it and call `process_event` yourself — no `EventProcessor`, no background thread. See *Testing DCB code*.
- **`tests/integration/`** — API-level tests using `fastapi.testclient.TestClient` against the real `create_app()`, via the shared `client` fixture in `tests/integration/conftest.py`. Never build a local `FastAPI()`: testing the real app is what catches route-prefix collisions between slices.
- **`tests/unit/`** and **`tests/documentation/`** — reserved for their respective purposes. Add real tests as soon as there's non-trivial logic to cover (a slice's `_tags()`, a validation branch, a runnable doctest); a placeholder test is only a stopgap for a suite that's genuinely empty so far, never a step to perform on principle.
- **`with TestClient(app) as client:`, not a bare `TestClient(app)`,** whenever the app defines a `lifespan`. The `with` block is what drives the lifespan context manager; without it the state the lifespan yields never exists and every route raises `AttributeError` on `request.state.dcb_app`.
- **Never `time.sleep` to wait for a background thread.** `wait_for_tracked_position(context_name, position, timeout=5)` exists for this; `timeout` is keyword-only. Call it on the **view**, or for an automation on the event store's `recorder`, never on a processor (the supervisor may already have replaced it). It blocks the calling thread, not the event loop — safe to call from a sync test against an async app.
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
| `shared/problem.py` | setup |
| `shared/idempotency.py` | setup |
| `shared/command.py` | setup |
| `shared/metadata.py` | setup |
| `shared/telemetry.py` | setup |
| `shared/application.py` | setup |
| `shared/view.py` | setup |
| `shared/supervisor.py` | setup |
| `main.py` | setup |
| `worker.py` | setup |
| `health.py` | the first time a slice registers a **processor** in `main.py` (see *Supervising projections*) |
| `shared/auth.py` | the first time a slice's screen names an **actor** to enforce (see *Authentication and authorisation*) |

Each is written **once** per project and is never a per-slice artefact. The last two are deferred to first use, because each is dead code until the board asks for it — but Step 0 still checks for them, and a slice that finds one missing creates it before the slice, not alongside it.

`health.py` holds the `/livez` and `/readyz` routes, and the slice that registers the **first** processor adds it, whatever that slice's type. The routes have nothing to report until a processor exists, and a processor without them can die unobserved. See *Supervising projections* → *The `/livez` and `/readyz` routes*.

**Shared modules import each other by module path; everything else imports from `shared`.** Inside `shared/`, import a sibling as `from snake_case({ProjectName}).shared.metadata import ...`, in any direction that makes no cycle, and never from `snake_case({ProjectName}).shared` itself: such an import fails or works depending on the order of the re-exports. Everything outside `shared/` (the entrypoints, the slices and the tests) imports from `snake_case({ProjectName}).shared`.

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
4. **Create `src/snake_case({ProjectName})/shared/problem.py`** — the base of every refusal that the API answers as problem+json, and the one handler that answers them. Domain errors subclass `DomainError`, and the idempotency errors share its base. See *Domain rejections* below.
   ```python
   # Copyright {YYYY} {ProjectAuthor}
   """Answer every refusal of a well-formed request as problem+json (RFC 9457)."""

   from typing import Any, ClassVar

   from fastapi import FastAPI, Request, status
   from fastapi.responses import JSONResponse

   from snake_case({ProjectName}).shared.api import ApiModel

   PROBLEM_DOCS_URL = "/docs"


   class Problem(ApiModel):
       """The body of a problem+json response."""

       type: str
       title: str
       status: int
       detail: str
       instance: str


   PROBLEM_CONTENT: dict[str, Any] = {
       "application/problem+json": {"schema": Problem.model_json_schema()},
   }


   class ProblemError(Exception):
       """A refusal that the API answers as problem+json."""

       status_code: ClassVar[int]
       problem_type: ClassVar[str]
       title: ClassVar[str]
       detail: ClassVar[str]


   class DomainError(ProblemError):
       """A business rule refused a well-formed command."""

       status_code = status.HTTP_409_CONFLICT


   async def _answer_problem(request: Request, exc: Exception) -> JSONResponse:
       """Answer a `ProblemError` as problem+json linking the documentation."""
       assert isinstance(exc, ProblemError)  # noqa: S101
       problem = Problem(
           type=exc.problem_type,
           title=exc.title,
           status=exc.status_code,
           detail=exc.detail,
           instance=request.url.path,
       )
       link = f'<{PROBLEM_DOCS_URL}>; rel="describedby"; type="text/html"'
       return JSONResponse(
           problem.model_dump(),
           status_code=exc.status_code,
           headers={"Link": link},
           media_type="application/problem+json",
       )


   def install_problems(app: FastAPI) -> None:
       """Answer every `ProblemError`, whichever module raises it."""
       app.add_exception_handler(ProblemError, _answer_problem)
   ```
5. **Create `src/snake_case({ProjectName})/shared/idempotency.py`** — copy it from **`.build-kit/references/idempotency.md`**, which holds the whole module verbatim.
6. **Create `src/snake_case({ProjectName})/shared/command.py`** — what every command route declares in the OpenAPI spec, how it runs its slice and how it answers. State-change slices subclass `IdempotentSlice` from `idempotency.py`, so there is no base class here. See *Command outcomes* and *Idempotency* below.
   ```python
   # Copyright {YYYY} {ProjectAuthor}
   """Declare what every command route answers, run its slice and answer it."""

   from typing import TYPE_CHECKING, Any

   from eventsourcing import IntegrityError
   from fastapi import Response, status
   from fastapi.responses import JSONResponse

   from snake_case({ProjectName}).shared.api import POSITION_HEADER
   from snake_case({ProjectName}).shared.problem import PROBLEM_CONTENT, ProblemError

   if TYPE_CHECKING:
       from collections.abc import Callable

       from eventsourcing.pydantic import DcbApplication

       from snake_case({ProjectName}).shared.api import ApiModel
       from snake_case({ProjectName}).shared.idempotency import IdempotentSlice

   MAX_COMMAND_ATTEMPTS = 3


   class CommandConflictError(ProblemError):
       """Other appends got in first on every attempt to run a command."""

       status_code = status.HTTP_409_CONFLICT
       problem_type = "command_conflict"
       title = "Command conflicted"
       detail = "Other commands changed the same data. Send the request again."


   COMMAND_RESPONSES: dict[int | str, dict[str, Any]] = {
       status.HTTP_201_CREATED: {
           "headers": {
               POSITION_HEADER: {
                   "description": (
                       "The sequence position of the last event the command "
                       "recorded. On a retry, a position at or after it."
                   ),
                   "schema": {"type": "integer"},
               },
           },
       },
       status.HTTP_204_NO_CONTENT: {"description": "The command recorded nothing."},
       status.HTTP_400_BAD_REQUEST: {
           "description": (
               "The idempotency key, or a webhook's delivery id, is missing or invalid."
           ),
           "content": PROBLEM_CONTENT,
       },
       status.HTTP_409_CONFLICT: {
           "description": (
               "A business rule refused the command, or other commands kept "
               "conflicting with it (`command_conflict`)."
           ),
           "content": PROBLEM_CONTENT,
       },
       status.HTTP_422_UNPROCESSABLE_CONTENT: {
           "description": (
               "The request failed validation, or its idempotency key recorded a "
               "different request."
           ),
           "content": {
               **PROBLEM_CONTENT,
               "application/json": {"schema": {"type": "object"}},
           },
       },
   }

   # A webhook answers 202 where a command answers 201: the external event is
   # accepted, and the domain's command runs later, in an automation.
   WEBHOOK_RESPONSES: dict[int | str, dict[str, Any]] = {
       status.HTTP_202_ACCEPTED: COMMAND_RESPONSES[status.HTTP_201_CREATED],
       **{
           code: response
           for code, response in COMMAND_RESPONSES.items()
           if code != status.HTTP_201_CREATED
       },
   }


   def run_command[TSlice: IdempotentSlice](
       app: DcbApplication,
       new_slice: Callable[[], TSlice],
   ) -> tuple[int, TSlice]:
       """
       Run a command, and run it again when another append got in first.

       A slice instance runs once, so every attempt builds a fresh one. The next
       attempt of a concurrent duplicate finds the first request's event under its
       key, and replays it.

       Args:
           app: The application that records.
           new_slice: Builds the command's slice.

       Returns:
           What `do()` returned, and the slice that it ran.

       Raises:
           CommandConflictError: Every attempt conflicted.

       """
       attempt = 1
       while True:
           slice_ = new_slice()
           try:
               return app.do(slice_), slice_
           except IntegrityError as exc:
               if attempt == MAX_COMMAND_ATTEMPTS:
                   raise CommandConflictError from exc
           attempt += 1


   def command_response(
       recorded: int,
       slice_: IdempotentSlice,
       body: ApiModel | None = None,
       *,
       status_code: int = status.HTTP_201_CREATED,
   ) -> Response:
       """
       Answer a command, and a retry of it.

       Args:
           recorded: What `do()` returned for the slice.
           slice_: The slice that `do()` ran.
           body: The response body of a creating command.
           status_code: The answer when events were recorded. A webhook passes 202.

       Returns:
           `status_code` with the position when the command, now or originally,
           recorded events, and 204 otherwise.

       """
       position = recorded or slice_.replay_position
       if position is None:
           return Response(status_code=status.HTTP_204_NO_CONTENT)
       headers = {POSITION_HEADER: str(position)}
       if body is None:
           return Response(status_code=status_code, headers=headers)
       return JSONResponse(
           body.model_dump(mode="json", by_alias=True),
           status_code=status_code,
           headers=headers,
       )
   ```
7. **Create `src/snake_case({ProjectName})/shared/metadata.py`** — copy it from **`.build-kit/references/metadata.md`**, which holds the whole module verbatim. Do not derive it from the *Event metadata* section below; that section is the rationale, the reference file is the source. Create it now, unconditionally, for the same reason as `telemetry.py`: it costs nothing, and a project that ships without a `correlation_id` cannot retrofit one onto events already written.
8. **Create `src/snake_case({ProjectName})/shared/telemetry.py`** — copy it from **`.build-kit/references/telemetry.md`**, which holds the whole module verbatim. Do not derive it from the *Observability* section above; that section is the rationale, the reference file is the source. Create it now, unconditionally: the dependencies are already declared, it costs nothing at runtime with no exporter configured, and a project that ships without it never acquires it later.
9. **Create `src/snake_case({ProjectName})/shared/application.py`** — the one process-wide application. Import `DcbApplication` from `eventsourcing.pydantic`, **not** the generic `GenericDcbApplication` from `eventsourcing.application` — the Pydantic module wires the `Transcoder` this project needs. The `do()` and `save()` overrides are written **here, once**, and are not per-slice edits; see *Command outcomes* and *Observability*.
   ```python
   from typing import TYPE_CHECKING, Any, overload

   from eventsourcing.pydantic import DcbApplication
   from fastapi import Request  # noqa: TC002  # FastAPI resolves it at runtime.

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
10. **Create `src/snake_case({ProjectName})/shared/view.py`** — the read side's counterpart to `command.py`: everything a view route needs to report the position it reflects. See *View positions* below for why each piece exists.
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
11. **Create `src/snake_case({ProjectName})/shared/supervisor.py`** — copy it from **`.build-kit/references/supervisor.md`**, which holds the whole module verbatim.
12. **Create `src/snake_case({ProjectName})/shared/__init__.py`** — the one import path for shared code outside `shared/`. It re-exports every public name of the modules above with a redundant alias, which tells ruff a re-export from an unused import. A public name added to a shared module gets its line here in the same commit.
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
       MAX_COMMAND_ATTEMPTS as MAX_COMMAND_ATTEMPTS,
       WEBHOOK_RESPONSES as WEBHOOK_RESPONSES,
       CommandConflictError as CommandConflictError,
       command_response as command_response,
       run_command as run_command,
   )
   from snake_case({ProjectName}).shared.idempotency import (
       IDEMPOTENCY_KEY_HEADER as IDEMPOTENCY_KEY_HEADER,
       IDEMPOTENCY_TAG_KEY as IDEMPOTENCY_TAG_KEY,
       MAX_DELIVERY_ID_LENGTH as MAX_DELIVERY_ID_LENGTH,
       DeliveryIdError as DeliveryIdError,
       IdempotencyError as IdempotencyError,
       IdempotencyKey as IdempotencyKey,
       IdempotencyKeyReused as IdempotencyKeyReused,
       IdempotencyMiddleware as IdempotencyMiddleware,
       IdempotentSlice as IdempotentSlice,
       MalformedIdempotencyKeyError as MalformedIdempotencyKeyError,
       MissingIdempotencyKeyError as MissingIdempotencyKeyError,
       idempotency_key as idempotency_key,
       install_idempotency as install_idempotency,
       parse_idempotency_key as parse_idempotency_key,
       webhook_key as webhook_key,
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
   from snake_case({ProjectName}).shared.problem import (
       PROBLEM_CONTENT as PROBLEM_CONTENT,
       PROBLEM_DOCS_URL as PROBLEM_DOCS_URL,
       DomainError as DomainError,
       Problem as Problem,
       ProblemError as ProblemError,
       install_problems as install_problems,
   )
   from snake_case({ProjectName}).shared.supervisor import (
       MAX_FAILURES as MAX_FAILURES,
       Processors as Processors,
       processor_app as processor_app,
       supervise as supervise,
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
13. **Create `src/snake_case({ProjectName})/main.py`** — the lifespan opens the application and then `Processors`, which runs whichever registered processors belong in the API (see *Projection runners*).
   ```python
   from contextlib import asynccontextmanager
   from typing import TYPE_CHECKING

   from fastapi import FastAPI

   from snake_case({ProjectName}).shared import (
       MetadataMiddleware,
       Processors,
       {ProjectName}App,
       configure_telemetry,
       install_idempotency,
       install_problems,
       instrument_app,
       instrument_recorder,
   )

   if TYPE_CHECKING:
       from collections.abc import AsyncIterator


   @asynccontextmanager
   async def lifespan(_: FastAPI) -> AsyncIterator[dict]:
       """Run the application and this process's event processors."""
       with {ProjectName}App() as dcb_app:
           instrument_recorder(dcb_app)
           with Processors(dcb_app) as processors:
               # Each slice with a processor registers it here and in worker.py.
               yield {"dcb_app": dcb_app, "processors": processors}


   def create_app() -> FastAPI:
       """Build the FastAPI application, wiring in every slice's router."""
       configure_telemetry()
       app = FastAPI(lifespan=lifespan)
       instrument_app(app)
       install_problems(app)
       install_idempotency(app)
       app.add_middleware(MetadataMiddleware)
       return app
   ```
   Two orderings are load-bearing: `configure_telemetry()` comes **first** in `create_app()`, because `instrument_app` does nothing unless it finds the state that call sets; and `instrument_recorder(dcb_app)` comes **after** the application is constructed, because `recorder` is set in `__init__`.

   A slice's build step adds its `include_router` line inside `create_app()` and, if it has a processor, its registration inside the lifespan and in `worker.py`. `health.py`'s router goes last, added with the project's first processor.
14. **Create `src/snake_case({ProjectName})/worker.py`** — the entrypoint that compose runs as the `worker` service, and that the import contracts name. It runs the durable processors until it is stopped, and exits with status 1 if one fails for good. With none registered it idles, which keeps the service from restarting in a loop.
   ```python
   import logging
   import signal
   import sys
   import threading

   from eventsourcing.popo import POPODcbRecorder

   from snake_case({ProjectName}).shared import (
       Processors,
       {ProjectName}App,
       configure_telemetry,
       instrument_recorder,
   )


   def main() -> None:
       """Run the durable event processors until stopped or until one fails."""
       logging.basicConfig(level=logging.INFO)
       configure_telemetry()
       with {ProjectName}App() as dcb_app:
           if isinstance(dcb_app.recorder, POPODcbRecorder):
               msg = "The event store is in memory, so the API runs every processor."
               sys.exit(msg)
           instrument_recorder(dcb_app)
           stopped = threading.Event()
           for signum in (signal.SIGINT, signal.SIGTERM):
               signal.signal(signum, lambda *_: stopped.set())
           with Processors(dcb_app, worker=True) as processors:
               # Each slice with a processor registers it here and in main.py.
               while not stopped.is_set() and not processors.ended.wait(0.5):
                   pass
               failed = processors.gave_up() + processors.died()
       if failed:
           msg = f"The worker stopped after a processor failed: {', '.join(failed)}"
           sys.exit(msg)


   if __name__ == "__main__":
       main()
   ```
15. **Create `tests/integration/conftest.py`** with the shared `client` and `dcb_app` fixtures only — slice-specific fixtures (ids, seeded histories) belong in each slice's own test module, not here.
   ```python
   from typing import TYPE_CHECKING

   import pytest
   from fastapi.testclient import TestClient

   from snake_case({ProjectName}).main import create_app

   if TYPE_CHECKING:
       from collections.abc import Iterator

       from snake_case({ProjectName}).shared import {ProjectName}App


   @pytest.fixture
   def client() -> Iterator[TestClient]:
       """Run the app's lifespan and expose a TestClient bound to it."""
       with TestClient(create_app()) as client:
           yield client


   @pytest.fixture
   def dcb_app(client: TestClient) -> {ProjectName}App:
       """Return the application that the client's requests record in."""
       return client.app_state["dcb_app"]
   ```
16. **Create `tests/unit/test_metadata.py`** and **`tests/integration/test_metadata.py`** — both in `.build-kit/references/metadata.md`. The unit tests pin the pure functions and the seeding rules; the middleware needs the integration suite, because `httpx` lives in the `integration` dependency group and because the claim worth testing — that the contextvar reaches the *route handler* — needs a live ASGI stack to be worth anything.
17. **Create `tests/unit/test_telemetry.py`** — also in `.build-kit/references/telemetry.md`. These are real tests of real logic, not placeholders: they pin the no-op path, the idempotence of `instrument_recorder`, and that no wrapper swallows an exception. They must pass **without** `opentelemetry-sdk` installed, which is what proves the no-op path.
18. **Create `tests/unit/test_view.py`** — real tests too, and the cheapest place to pin the position contract, since `is_behind` and `view_headers` are pure functions. Cover every branch: no `at_least` given, `current is None`, `current < at_least`, `current == at_least`, `current > at_least`, and that `view_headers(None)` omits `X-Sequence-Position` while still carrying `Cache-Control`. The two `None` cases mean opposite things — "no precondition" versus "nothing processed yet" — and a test that only exercises one of them will not catch them being collapsed.

    Also assert that **every documented response declares `X-Sequence-Position`** — the 200 and 425 in `VIEW_RESPONSES`, plus `NOT_FOUND_RESPONSE` — and that `VIEW_RESPONSES` holds *only* those two status codes, so 404 stays opt-in for the views that genuinely have an absence case. This is not busywork over a constant: a header the routes send but the spec omits is invisible to every generated client, and **no request-level test can catch it**, because the response the route actually returns is correct. The omission is only visible in `docs/openapi.json`, which nothing else asserts on.
19. **Create `tests/unit/test_command.py`** — what a command route declares, how it runs its slice and how it answers. As for views, a header or status the routes send but the spec omits is invisible to every generated client, and no request-level test can catch it, so these read the spec of a route built for the purpose.
   ```python
   # Copyright {YYYY} {ProjectAuthor}
   """Unit tests for what a command route declares, runs and answers."""

   from typing import TYPE_CHECKING, Annotated, Any
   from uuid import UUID, uuid4

   import pytest
   from eventsourcing import Selector, Tagged, event
   from eventsourcing.pydantic import Decision
   from fastapi import Depends, FastAPI, Response, status

   from snake_case({ProjectName}).shared import (
       COMMAND_RESPONSES,
       IDEMPOTENCY_KEY_HEADER,
       MAX_COMMAND_ATTEMPTS,
       POSITION_HEADER,
       WEBHOOK_RESPONSES,
       ApiModel,
       CommandConflictError,
       IdempotencyKey,
       IdempotentSlice,
       {ProjectName}App,
       command_response,
       install_idempotency,
       run_command,
       webhook_key,
   )

   if TYPE_CHECKING:
       from collections.abc import Callable, Iterator


   class _Slice(IdempotentSlice):
       """A command slice that is only ever answered for."""

       def consistency_boundary(self) -> list[Selector]:
           """Select what the key recorded."""
           return self.key_selectors()

       def execute(self) -> None:
           """Record nothing."""


   class _Body(ApiModel):
       """A creating command's response body."""

       thing_id: int


   @pytest.fixture
   def operations() -> dict[str, Any]:
       """Return the spec of a command route and of a webhook route, by path."""
       app = FastAPI()
       install_idempotency(app)

       @app.post(
           "/things/poke",
           status_code=status.HTTP_201_CREATED,
           response_class=Response,
           responses=COMMAND_RESPONSES,
       )
       def poke(_key: IdempotencyKey) -> None: ...

       @app.post(
           "/webhooks/thing-poked",
           status_code=status.HTTP_202_ACCEPTED,
           response_class=Response,
           responses=WEBHOOK_RESPONSES,
       )
       def poked(_key: Annotated[UUID, Depends(webhook_key("webhook-id"))]) -> None: ...

       return {path: item["post"] for path, item in app.openapi()["paths"].items()}


   @pytest.mark.parametrize(
       ("path", "header"),
       [
           ("/things/poke", IDEMPOTENCY_KEY_HEADER),
           ("/webhooks/thing-poked", "webhook-id"),
       ],
   )
   def test_the_key_header_is_declared_required(
       operations: dict[str, Any],
       path: str,
       header: str,
   ) -> None:
       """A generated client must send it."""
       (parameter,) = operations[path]["parameters"]

       assert (parameter["name"], parameter["in"]) == (header, "header")
       assert parameter["required"] is True


   @pytest.mark.parametrize(
       ("path", "success", "other"),
       [
           ("/things/poke", "201", "202"),
           ("/webhooks/thing-poked", "202", "201"),
       ],
   )
   def test_the_command_responses_are_declared(
       operations: dict[str, Any],
       path: str,
       success: str,
       other: str,
   ) -> None:
       """The position on success, and problem+json for every refusal."""
       responses = operations[path]["responses"]

       position = responses[success]["headers"][POSITION_HEADER]
       assert position["schema"] == {"type": "integer"}
       assert other not in responses
       for refusal in ("400", "409", "422"):
           assert "application/problem+json" in responses[refusal]["content"]
       assert "application/json" in responses["422"]["content"]  # Validation errors.


   def test_only_a_command_declares_the_echo(operations: dict[str, Any]) -> None:
       """A command's responses carry the key back, and a webhook's do not."""
       command = operations["/things/poke"]["responses"]
       webhook = operations["/webhooks/thing-poked"]["responses"]
       for code in ("201", "204", "409", "422"):
           assert IDEMPOTENCY_KEY_HEADER in command[code]["headers"]
       for response in webhook.values():
           assert IDEMPOTENCY_KEY_HEADER not in response.get("headers", {})


   @pytest.mark.parametrize(
       ("recorded", "replayed", "code", "position"),
       [
           (7, None, status.HTTP_201_CREATED, "7"),
           (0, 5, status.HTTP_201_CREATED, "5"),
           (0, None, status.HTTP_204_NO_CONTENT, None),
       ],
   )
   def test_command_response(
       recorded: int,
       replayed: int | None,
       code: int,
       position: str | None,
   ) -> None:
       """A replay answers like the command that recorded, not like a silent one."""
       slice_ = _Slice(uuid4())
       slice_.replay_position = replayed

       response = command_response(recorded, slice_)

       assert response.status_code == code
       assert response.headers.get(POSITION_HEADER) == position
       assert response.body == b""


   def test_command_response_names_the_body_in_camel_case() -> None:
       """A creating command answers with its minted id."""
       response = command_response(3, _Slice(uuid4()), _Body(thing_id=1))

       assert response.body == b'{"thingId":1}'


   @pytest.mark.parametrize(
       ("recorded", "replayed", "code"),
       [
           (7, None, status.HTTP_202_ACCEPTED),
           (0, 5, status.HTTP_202_ACCEPTED),
           (0, None, status.HTTP_204_NO_CONTENT),
       ],
   )
   def test_a_webhook_is_accepted_not_created(
       recorded: int,
       replayed: int | None,
       code: int,
   ) -> None:
       """A redelivery is accepted like the first delivery."""
       slice_ = _Slice(uuid4())
       slice_.replay_position = replayed

       response = command_response(
           recorded,
           slice_,
           status_code=status.HTTP_202_ACCEPTED,
       )

       assert response.status_code == code


   class _Poked(Decision):
       """A thing was poked, only these tests record it."""


   class _Poke(IdempotentSlice):
       """Poke a thing, with something happening between its read and its append."""

       def __init__(
           self,
           idempotency_key: UUID,
           meanwhile: Callable[[], object] = lambda: None,
       ) -> None:
           super().__init__(idempotency_key)
           self.meanwhile = meanwhile
           self.poked_under_key = False

       def consistency_boundary(self) -> list[Selector]:
           """Select the thing and whatever this key recorded."""
           return [
               Selector(types=[_Poked], tags=["thing:1"]),
               *self.key_selectors(),
           ]

       @event(_Poked)
       def _(self) -> None:
           if self.recorded_under_key():
               self.poked_under_key = True

       def execute(self) -> None:
           """Replay a retry, and otherwise poke."""
           self.meanwhile()
           if self.poked_under_key:
               self.replay()
               return
           self.trigger_event(_Poked, ["thing:1", *self.key_tags()])


   @pytest.fixture
   def app() -> Iterator[{ProjectName}App]:
       """Provide an application over an empty in-memory store."""
       with {ProjectName}App() as app:
           yield app


   def _poke_by_someone_else(app: {ProjectName}App) -> None:
       app.events.append([Tagged(decision=_Poked(), tags=["thing:1"])])


   def test_run_command_retries_a_conflict_with_a_fresh_slice(
       app: {ProjectName}App,
   ) -> None:
       """The second attempt reads what got in first, and records."""
       key = uuid4()
       interference = [lambda: _poke_by_someone_else(app)]

       recorded, slice_ = run_command(
           app,
           lambda: _Poke(key, interference.pop() if interference else lambda: None),
       )

       assert recorded == app.recorder.head()
       assert slice_.replay_position is None
       assert len(list(app.events.read())) == 2


   def test_run_command_gives_up_after_the_last_attempt(app: {ProjectName}App) -> None:
       """Every attempt conflicts, and none records."""
       attempts: list[_Poke] = []

       def new_slice() -> _Poke:
           attempts.append(_Poke(uuid4(), lambda: _poke_by_someone_else(app)))
           return attempts[-1]

       with pytest.raises(CommandConflictError):
           run_command(app, new_slice)

       assert len(attempts) == MAX_COMMAND_ATTEMPTS
       assert len(list(app.events.read())) == MAX_COMMAND_ATTEMPTS  # Theirs only.


   def test_run_command_replays_a_concurrent_duplicate(app: {ProjectName}App) -> None:
       """The first request records while the second is between read and append."""
       key = uuid4()
       duplicate = [lambda: app.do(_Poke(key))]

       recorded, slice_ = run_command(
           app,
           lambda: _Poke(key, duplicate.pop() if duplicate else lambda: None),
       )

       assert recorded == 0
       assert slice_.replay_position == app.recorder.head()
       assert len(list(app.events.read())) == 1
   ```
20. **Create `tests/integration/test_problem.py`** — a domain error reaches the client as 409 problem+json, through the handler that `create_app()` installs.
   ```python
   # Copyright {YYYY} {ProjectAuthor}
   """Test that the application answers a domain error as problem+json."""

   from fastapi import status
   from fastapi.testclient import TestClient

   from snake_case({ProjectName}).main import create_app
   from snake_case({ProjectName}).shared import DomainError


   class _RefusedError(DomainError):
       """A rule only this test enforces."""

       problem_type = "refused_by_test"
       title = "Refused"
       detail = "The rule refused the command."


   def test_a_domain_error_answers_409_problem_json() -> None:
       """The body names the reason, and links the documentation."""
       app = create_app()

       @app.post("/things/refuse")
       def refuse() -> None:
           raise _RefusedError

       with TestClient(app) as client:
           response = client.post("/things/refuse")

       assert response.status_code == status.HTTP_409_CONFLICT
       assert response.headers["Content-Type"] == "application/problem+json"
       assert response.headers["Link"].startswith('</docs>; rel="describedby"')
       assert response.json() == {
           "type": "refused_by_test",
           "title": "Refused",
           "status": 409,
           "detail": "The rule refused the command.",
           "instance": "/things/refuse",
       }
   ```
21. **Create `tests/unit/test_supervisor.py`** — also in `.build-kit/references/supervisor.md`.
22. **Create `tests/unit/test_worker.py`** — also in `.build-kit/references/supervisor.md`.
23. **Create `tests/unit/test_idempotency.py`** — also in `.build-kit/references/idempotency.md`.
24. **Create `tests/integration/test_idempotency.py`** — also in `.build-kit/references/idempotency.md`.
25. **Fill in the remaining `TODO` placeholders** in `README.md`, `mkdocs.yml`, and `docs/index.md` with the project's display name, in `compose.yaml` with its kebab-case name (`container_name`, `OTEL_SERVICE_NAME`, `POSTGRES_USER`, and the `pg_isready -U` user) and the `TODO_PERSISTENCE_MODULE` prefix with `{ProjectName}App`'s context name in upper case (the class name, `{PROJECTNAME}APP`, unless it sets `default_context_name`), and in the production `Dockerfile`'s `uvicorn --factory TODO.main:create_app` and in the `compose.yaml` `worker` service's `TODO.worker` with the package name. None of them block the checks, but resolve them as part of setup rather than leaving them for later.

Do not create placeholder tests as part of this setup — see *Test layout* below. None of `tests/unit/test_metadata.py`, `tests/integration/test_metadata.py`, `tests/unit/test_telemetry.py`, `tests/unit/test_view.py`, `tests/unit/test_command.py`, `tests/integration/test_problem.py`, `tests/unit/test_supervisor.py`, `tests/unit/test_worker.py`, `tests/unit/test_idempotency.py`, or `tests/integration/test_idempotency.py` is one.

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
| `AUTOMATION` | `build-automation` | A `DownstreamDcbPolicy` that reacts to events by issuing a command, which it holds in its own slice package |
| `TRANSLATION` | `build-automation` | Read `description` and `notes` first; build what they ask for, an automation if they don't say |
| `UNDEFINED` or missing | by content, first match | `processors` → `build-automation`; `readmodels` → `build-state-view`; `commands` → `build-state-change`; events only → *Event-only slices* |

`build-state-view` then splits again, inside the skill: on-demand (the default — a
`QuerySlice` replayed per request, no background thread) or materialized (a
`ReadModelPolicy` that an `EventProcessor` keeps up to date). The skill's own Steps 3–7
dispatch to `references/on-demand.md` or `references/materialized.md`; read exactly one.

A slice with a processor registers it in `main.py` **and** `worker.py`, with
`processors.add_view(name, create_policy)` for a materialized view or
`processors.add_automation(name, PolicyClass)` for an automation. A view slice exports
`create_policy()`, and an automation exports its policy class, which takes only the
application. See *Projection runners*.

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
and the code must have no field that `slice.json` lacks. The id a creating command mints
counts as covered by the response field that returns it (see *API addressing*). Field names
must match `slice.json`: exactly as written in the API, and in snake_case in Python (`itemId` →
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
- `app.do(slice_instance)` — pass an **instance**, not the class; `do()` internally calls `slice.execute()` with no arguments, so command arguments must live on `self`. An instance runs once: a second `do()` raises `ProgrammingError`.
- **`@event` handlers receive only the fields they declare.** The library inspects the handler's signature and passes only the matching kwargs — so `def _(self): ...` and `def _(self, order_id: str): ...` are both valid on the same event type. Declare only the fields the handler actually needs.
- **Selector tags ⊆ trigger tags.** Every tag a `consistency_boundary()` selector asks for must be present on the tags the emitting slice passes to `trigger_event(..., tags=...)`. If the selector's tags aren't a subset, the replay misses the event and the next command (or view) sees a history in which it never happened.
- **An empty selector is not "no boundary" — it is the whole store.** `do()` always advances a slice before it executes, so `Selector()`, or a boundary of `[]`, replays every event ever recorded into the slice, and the append raises `IntegrityError` if *any* event landed since that read. Two concurrent commands for unrelated entities then conflict. Always scope `types`/`tags` to the entity.
- **`do()` returns the position** of the last event a command slice recorded, as an `int`, or 0 when it recorded nothing. It is the value `wait_for_tracked_position` waits for. For a query slice, `do()` returns the slice itself.

### Application wiring

- **One `{ProjectName}App` per process**, created by the FastAPI lifespan in `src/snake_case({ProjectName})/main.py`; slices never subclass `DcbApplication`. Separate `DcbApplication()` instances each get their own in-memory store (`PERSISTENCE_MODULE` defaults to `eventsourcing.popo`), so per-slice applications silently cannot see each other's events — an event written through one endpoint would be invisible to the next.
- **The lifespan *yields* `{"dcb_app": app}`; `get_application` reads `request.state.dcb_app`.** Starlette merges the yielded mapping into the lifespan scope state and shallow-copies it into every request scope, so handlers can't clobber it. Do not assign to `app.state` — it is a different object that never receives lifespan state.
- **`DcbApplication` is a context manager.** Hold it with `with`, never `lru_cache` — the latter has no teardown hook, so `close()` (and, under Postgres, the connection-pool teardown) never runs.
- **A slice with a route adds to `main.py` one router import and one `include_router` line**, appended to the block. A slice with a processor also registers it, in `main.py`'s lifespan and in `worker.py`. Registration order of routers is load-bearing when a literal segment could be matched by another route's path parameter; see *API addressing* → *Never let a literal segment sit where a path parameter could match it*. `application.py` is never edited *by a slice*, because `do()` is generic over every slice. (The process-wide `do()` and `save()` overrides are written once and are not per-slice edits — see *Observability*.)
- **Materialized views and automations work on the same event store**, through an `EventProcessor`, which closes its upstream application and its policy when it closes. `supervise()` therefore builds each one inside `with`, over an application from `processor_app()`, stops it with `stop()`, and after an error rebuilds it rather than restarting it (ADR032). A slice never builds a processor; it registers with `Processors`. See *Projection runners*.

### API names

The public API uses `slice.json`'s camelCase names; Python uses snake_case. Request bodies, responses, path and query parameters, and so `docs/openapi.json`, spell each name as `slice.json` does. Python code, slices, boundary tags and event `Decision` classes stay snake_case.

- **Every request and response model subclasses `ApiModel`** from `snake_case({ProjectName}).shared`, nested ones included, never `BaseModel` directly. It puts `course_id` on the wire as `courseId`. Routes and tests still construct models with Python names; the same setting accepts a snake_case request body too, though the spec never shows those names. pyrefly does not report a missing or misspelled argument to these constructors, so only a test that runs the route catches one.
- **Set `Field(alias=…)` wherever `to_camel(python_name)` differs from the `slice.json` name.** `item_id` becomes `itemId` and `sku` stays `sku`, so a `slice.json` that says `itemID` needs `item_id: str = Field(alias="itemID")`, and one that says `SKU` needs the same. Digits can surprise too: `is_2fa_enabled` becomes `is2FaEnabled`.
- **Path and query parameters declare their alias.** The path template holds the `slice.json` name and the handler keeps snake_case: `"/licences/{licenceId}/cancel"` with `licence_id: Annotated[UUID, Path(alias="licenceId")]`, and `check_in: Annotated[date, Query(alias="checkIn")]` for a query parameter. A one-word name such as `guests` needs no alias. **A dependency that reads the same parameter declares the same alias**; without it, FastAPI reads a query parameter instead.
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
- **The backend mints a new entity's id** (ADR025). The route of a creating command calls `uuid4()`, passes the id to the slice for the boundary tag and the decision, and returns it by name in the 201 body, as in `{"courseId": "…"}`. The request has no id field, even where `slice.json` lists the id among the command's fields, and the response body holds nothing else. A webhook is the exception: it keeps the external system's ids, as the sender gave them.
- **`{situation}`** — what the reader is looking at, not what the projection is called: `profile`, `itinerary`, `upcoming-arrivals`, `cancellation-context`. `ViewDogProfile` is the slice; `profile` is the situation.
- **`{external-event}`** — the *external* event's own name, **past participle**, kebab-case: `student-registered`, `payment-settled`. Not an imperative. Read the board before choosing it: an automation slice fed from outside has an external event upstream of the automation and a command *downstream* of it, so the thing crossing the wire is the event, and the command is ours to issue afterwards. `POST /students/register` states the opposite — that the caller is instructing us and that we may decline — when in fact the upstream system has already decided and our only honest answers are "recorded" and "retry me". The endpoint's behaviour has to agree: a redelivery is absorbed, because a sender's retry is not a second registration.
- **The OpenAPI tag names the entity, never the slice** — `tags=["{entities}"]` on the router, reusing the same pluralised, kebab-case entity kind as the path's `{entities}` segment. A tag is the only grouping a reader of `/docs` or a generated client gets, so one tag per slice groups nothing: it renders as a flat list of one-endpoint sections in build order. Tagging by entity puts every command and every view over a course under `courses`, whichever slice built it.
  - Every **command** path starts with `{entities}`, so for commands the tag is exactly the first path segment — including the creating ones: `POST /courses/register` is tagged `courses`.
  - A **collection view** sits at the root, so its tag is *not* its first segment. Take what the collection is **of**: `GET /course-catalogue` is tagged `courses`.
  - A genuinely global boundary (`tags=[]`) still has a subject; tag it with that. If no entity can be named, the slice is probably mis-scoped.
  - **An inbound webhook is tagged `webhooks`, not by its entity** — the one deliberate exception. `/webhooks/` is an operational boundary rather than a naming one: these are the paths an external retry loop hammers, that need signature verification and at-least-once tolerance, and that no first-party client should ever call. Filing `student-registered` under `students` puts it in the group a student-facing client browses and implies it is theirs to call.
- **The slice name still has to be traceable, so it lives in `operation_id`** — an explicit `operation_id="snake_case({SliceName})"` on the route. That, not the tag, is what links an endpoint back to the slice that built it in the generated spec.
- **The full path goes on the decorator; the router carries no `prefix`.** One greppable path string per slice, no path parameters hidden in a prefix, and no trailing-slash wart.
- **The entity id is a path parameter, not a body field**, whenever the command is nested under an *existing* entity. Drop it from the request model and pass it alongside: `{SliceName}Slice(licence_id=licence_id, **body.model_dump())`. Type an id this backend minted as `UUID`, so a malformed one answers 422 before the slice runs.
- **A command verifies every existing id it takes from a client**, before any domain rule. The usual check is that the command's own read returns at least one event for that id: an `@event` handler notes it, comparing the event's id because the idempotency key's selector also brings in other entities' events, and `execute()` raises `NotFoundError` from `eventsourcing` otherwise, which the route answers with 404 and declares in `responses=`. This is guidance, not a rigid rule, so pick what fits what an unknown id would break:
  - When the rule's own events can be absent for a known id, add the creating command's event to the boundary.
  - A command that names several ids checks each one.
  - An id that comes from outside this backend, such as a webhook sender's, or one that is harmless when unknown, needs no check.

  State the choice in the slice's docstring, and test the refusal.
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

A command route answers with the position its events were appended at, and that position is the whole outcome. The library's `do()` returns it for a command slice: the position of the last event recorded, or 0 when the command recorded nothing. Nothing else is captured, and no event ids are returned (ADR026).

- **`src/snake_case({ProjectName})/shared/command.py` is shared runtime, written once at *First-time project setup*** — never per-slice, and created before the slice if a project turns out to be missing it. Same rule as `telemetry.py`. It holds `COMMAND_RESPONSES`, `WEBHOOK_RESPONSES`, `command_response()`, `run_command()` and its `CommandConflictError`. Slices subclass the library's `CommandSlice`, through `IdempotentSlice` when a route runs them; on-demand view slices subclass `QuerySlice`.
- **A route runs its slice with `run_command()`, never `app.do()`.** An append that lands between the slice's read and its own raises `IntegrityError`, and an instance runs once. `run_command()` takes a callable that builds the slice, runs a fresh one for each of `MAX_COMMAND_ATTEMPTS`, and returns what `do()` returned with the slice that ran, which `command_response()` needs. When every attempt conflicts, it raises `CommandConflictError`, which answers 409 `command_conflict`; the caller sends the request again with the same key.
- **The position travels in the `X-Sequence-Position` header, never in the body** (ADR027). It is the value `wait_for_tracked_position` waits for, and the one a caller sends back to a view as `X-Sequence-Position-AtLeast`.
- **The body holds only domain data.** A creating command answers with its minted id, by name, and nothing else (ADR025). Every other command answers with an empty body.
- **A successful command answers 201, never 200.** Every command that succeeds appends events to the log, so the response *is* a creation — the verb in the slice name is beside the point (`UnsubscribeStudent` creates a `StudentUnsubscribed` event just as `RegisterCourse` creates a `CourseRegistered` one). Uniform status means a client never has to know which command it called to know what success looks like.
- **204 without the header means that the position is 0 and nothing was replayed.** A retry records nothing either, yet answers like the original; see *Idempotency*.
- **An inbound webhook answers 202, not 201 — the one exception, and it is about who did the work.** A webhook route records the *external* event; the command the domain actually runs is issued later by the automation that follows it, so at the moment the response goes out the thing the sender named has not happened yet. 201 would claim it had. 202 says "accepted, and I will act on it", which is both true and what a webhook sender expects. The route declares `status_code=status.HTTP_202_ACCEPTED` and `responses=WEBHOOK_RESPONSES`, and returns `command_response(..., status_code=status.HTTP_202_ACCEPTED)`. A redelivery answers 202 too, and the 204 branch and the header are the same as for a command, so the caller can still poll a view to find out when the automation has caught up. Do not generalise this to ordinary command routes: their work *is* done when they answer.

### Domain rejections

A business rule that refuses a well-formed command is a conflict, not a malformed request. The slice raises a typed domain error, and the API answers it with 409 as `application/problem+json` (ADR013). 422 stays for a request that fails Pydantic validation, and for a reused idempotency key.

```python
class CartFull(DomainError):  # noqa: N818
    """The cart has no room for another item."""

    problem_type = "cart_full"
    title = "Cart is full"
    detail = "Remove an item before adding another."
```

- **One class per reason a command is refused**, subclassing `DomainError` from `snake_case({ProjectName}).shared`, in the slice's own package. Never raise `ValueError` for a domain rejection.
- **You write each error's `problem_type` slug.** Clients branch on it, so it is public contract: name the reason in snake_case, and do not change it once published. `title` and `detail` are for people.
- **One handler answers every one.** `install_problems()` in `create_app()` registers it, so a route has no `try`/`except` for a domain error.
- **`COMMAND_RESPONSES` declares the 409.** A route that can refuse also names its slugs in that response's description, so they reach `docs/openapi.json`; see the route under *Idempotency*.
- **Tests assert the class**, not a message: `then_raises(CartFull)`.

### View positions

A command answers with the position its events landed at; a view answers with the position it *reflects*. Together those two numbers are what make read-your-writes checkable: a caller keeps the `X-Sequence-Position` of its command's answer and polls the view until the view has reached it. Without this, a client that has just written cannot tell a stale read from a settled one, and — for a materialized view — cannot tell staleness from the entity genuinely not existing, because both read as 404.

The polling is the **client's** job, on whatever interval it likes. The server answers immediately, every time.

**Two position sources, both already provided by the library.** Neither needs new plumbing on the slice:

| View kind | Current position |
|---|---|
| On-demand (`QuerySlice` replay) | `view.last_known_position`, set by `repository.advance()` inside `do()` |
| Materialized (`TrackingRecorder`) | `materialized_position(view)` — i.e. `view.max_tracked_position(context_name)` |

- **`last_known_position` is the store head, not the boundary's last event.** `advance()` assigns it `read_response.head`, and with no `limit` every recorder computes that as the global maximum position (`POPODcbRecorder` returns `self.events[-1].position`, `PostgresDcbRecorder` runs `SELECT MAX(id)`, and UmaDB reports its head). That is what puts it on the same scale as a command's `position` — and it means **an on-demand view is caught up by construction**, so its check always passes. Keep the check anyway: a client must not have to know which kind of view it is talking to in order to poll it.
- **Both are `int | None`, and `None` is not `0`.** For an on-demand view it means the store is empty; for a materialized one, that the projection has processed nothing yet. Undefined is not "at the beginning", so **omit `X-Sequence-Position` entirely** rather than sending a placeholder.
- **A materialized view can stay behind a position whose events it does not read.** Its processor records positions only for the event types in its `topics`, so when the last event at or before the requested position is of another type, the view answers 425 until an event it reads arrives. This is a known limitation, accepted because a client sends back the position of its own command, whose events are usually the ones the view reads. An on-demand view never has it. State it in a materialized view's route docstring, and do not work around it in the route; checkpoints in filtered subscriptions would remove it, and the library and UmaDB offer none yet.
- **The precondition is checked *before* the 404.** Reversed, a caller polling for the entity it just created gets 404 on the first attempt and stops. Staleness outranks absence.
- **Not every view has a 404 to order against.** A *collection* view's absence is an empty collection at 200 — `/course-catalogue` over an empty store is a correct, complete answer, not a missing resource. Only a **single-entity** view has a genuine absence case, and only it raises the 404. Do not invent one to satisfy a template: an empty list that 404s tells a client the address is wrong when it is not. `VIEW_RESPONSES` therefore documents only 200 and 425; a single-entity route adds `responses={**VIEW_RESPONSES, status.HTTP_404_NOT_FOUND: NOT_FOUND_RESPONSE}`.
- **Every documented response declares the header, not just the 200.** `X-Sequence-Position` on the 425 is the whole reason a client can size its next poll, and on the 404 it is how a poller distinguishes "not there yet" from "not there" — but a header the route sends and the spec omits is invisible to every generated client. That is why `_POSITION_HEADER_SPEC` is declared once and shared by all three entries rather than inlined into the 200.
- **Never block in a route.** Do not reach for `view.wait_for_tracked_position()` here: it sleeps the *calling* thread, which in an `async def` route is the event loop, and even handed to a threadpool it pins one worker per waiting client. It is a test and supervisor tool. The route reports and returns.
- **Views send `Cache-Control: no-store`**, which `view_headers()` does for you. This is load-bearing rather than tidiness: the request header changes the *status* without changing the body, so it does not fragment a shared cache key the way a query parameter would. A cache that stored the 200 could otherwise replay it to a caller whose `X-Sequence-Position-AtLeast` was never met.
- **The precondition travels in a header, not the address.** `X-Sequence-Position-AtLeast` does not select a different resource — the representation is identical whatever the caller asks for; only the server's willingness to answer changes. That is a conditional request, in the same family as `If-None-Match`. The *API addressing* rules above are therefore untouched by this.
- **Route handlers still add no telemetry.** Unchanged: the HTTP span comes from `FastAPIInstrumentor` and the command span from `do()`.

### Projection runners

A materialized view is a `ReadModelPolicy` and an automation is a `DownstreamDcbPolicy`. The library's `EventProcessor` runs either one on threads of its own, and closing it closes its upstream application and its policy. Where a processor runs depends on where its state lives, so the backend each one resolves decides it. No setting chooses the split.

| Processor state | Runs in | Copies |
|---|---|---|
| In-memory view | every API process whose routes read it | one per process, each replaying from the start at startup |
| Postgres view | the worker | one per deployment |
| Automation over a durable event store | the worker | one per deployment |
| Anything, when the event store is in memory | the API | one |

The last row covers the test suites and `fastapi dev` without compose. An in-memory event store cannot be shared between processes, so the worker refuses to start on one. With a durable store, a stopped worker leaves Postgres views and automations standing still while the API stays healthy.

**Register every processor in both `main.py`'s lifespan and `worker.py`'s `main()`, with the same call.** The `Processors` registry in `shared/supervisor.py` starts it only where the table says.

```python
# Inside `with Processors(...) as processors:`, in main.py and in worker.py.
snake_case({SliceName})_view = processors.add_view(
    "snake_case({SliceName})",
    create_snake_case({SliceName})_policy,
)
processors.add_automation(
    "snake_case({AutomationName})",
    {AutomationName}Policy,
)
```

`main.py` also yields each view under its own key, for the routes to read; `worker.py` drops what `add_view` returns. A slice exports what these calls take, under its own names:

- **A view exports `create_policy()`**, which picks the view class by the view's persistence module and returns `{SliceName}Policy.construct(view_class)`. The policy sets `default_context_name = "snake_case({SliceName})"`, which prefixes its settings and names its tables.
- **An automation exports its policy class**, which takes only the application. The command it issues lives in the automation's own slice package, next to the policy (ADR030), so nothing passes it in.

The registry builds each processor like this, afresh at every restart:

| Processor | Each build | Each build reuses |
|---|---|---|
| In-memory view | `policy.process(processor_app(app))` | the policy, and so the view the routes hold |
| Postgres view | `create_policy().process(processor_app(app))` | nothing |
| Automation | `create_policy(processor_app(app)).process(processor_app(app), processor_name=name)` | nothing |

- **A processor owns the application it closes.** `processor_app()` returns the shared `{ProjectName}App` over an in-memory store, where closing does nothing, and a new application over a durable one. Never hand a processor the lifespan's durable application: its connection closes with the processor, and every route that uses it fails.
- **A closed Postgres policy stays closed.** Closing it closes the view's connection pool for good, so each build makes a new one. Closing an in-memory view's policy does nothing, so one policy serves the whole process.
- **A reader keeps its policy, not only the `read_model`.** A route that reads a Postgres view holds a policy that never processes. Once that policy is garbage-collected, it closes itself and the pool with it. `Processors` holds every view policy until shutdown; code that builds one elsewhere, such as a test, keeps it in a variable.
- **In-memory view methods validate before they mutate.** A rebuild replays the failed event into the same dictionary, which does not roll back as a Postgres transaction does. Do everything that can raise first, `_assert_tracking_uniqueness` included, then change the state and record the tracking position.
- **Every policy whose tracking lands in a shared recorder passes its own `processor_name`.** `process()` defaults it to the upstream application's name. Automations track in the event store, so `add_automation` passes the registered name. A view has a recorder of its own and keeps the default, which is the name `materialized_position` reads.
- **A Postgres view is selected in compose.** Set `upper_snake_case({SliceName})_PERSISTENCE_MODULE: "eventsourcing.postgres"` in the environment that the `app` and `worker` services share.
- **Lifespan ownership**: the application is entered **first** so it closes **last**. `Processors` is entered inside it, so every processor stops before the event store closes.

### Supervising projections

`src/snake_case({ProjectName})/shared/supervisor.py` is shared runtime, written once at *First-time project setup*. The module and its tests are in **`.build-kit/references/supervisor.md`** — copy them from there rather than deriving them from the rules below, which are the *why*, not the source. Same repair rule as `telemetry.py`.

One exception from `process_event` or `policy()` stops the processor without writing the tracking position. Nothing restarts it, and its view goes stale in silence. So `supervise(name, build, stopping)` runs every processor, in the API and in the worker: it builds the processor, runs `run_forever()` inside `with`, and after an error backs off and builds again. The new processor resumes at the tracked position, so the failed event is delivered again.

- **Failures count while the tracked position stands still**, whatever the exception type. A UmaDB outage surfaces as `umadb._umadb.CancelledByServerError`, not `OperationalError`, so a loop that retries only the latter would let it end the processor. Progress resets the count.
- **Progress clears the count at once**, not only at the next failure. A store that is down cannot report the position, so after a failure the supervisor waits for the rebuilt processor to move past the last one it read. One outage's failures then never add to the next one's.
- **At `MAX_FAILURES` it gives up.** With 10 failures and delays that double from 0.1s, that takes about 51s plus the time each attempt takes. The API then answers `/livez` and `/readyz` with 503. The worker stops its other processors and exits with status 1, so `restart: unless-stopped` replaces it. A poison event makes an automation give up this way, and so can separate outages with no event processed between them.
- **Shutdown sets `stopping` and calls `stop()` on each running processor.** `run_forever()` then raises `CancelledByUserError`, a clean exit. Never call `run_forever(timeout=0)`: it stops a live processor.
- **Do not wrap `process_event` or `policy()` in a blanket `try/except`.** Swallowing an event diverges the state from the log for good while health checks still report 200. An automation catches only its domain's refusals, returning `None` or a failure slice so that tracking advances.
- **Health routes report; they never restart.** Recovery is the supervisor's job, so health checks stay free of side effects.
- **The worker has no health routes.** Its health is whether its process runs: a poison event shows as a worker that keeps restarting and a growing lag.

#### The `/livez` and `/readyz` routes

**The first slice that registers a processor in `main.py` also adds these routes**, whatever its type. A processor with no health surface can die unobserved. If an earlier slice already added them, leave them as they are.

**They are two routes, not one, because an orchestrator asks two questions with two different remedies.** A single probe answers both and so answers neither actionably.

| | `/livez` | `/readyz` |
|---|---|---|
| Event store unreachable | 200 | 503: `event_store` |
| A view store the API reads is unreachable | 200 | 503: `view:<name>` |
| A processor given up on (`processors.gave_up()`) | 503 | 503: `<name>` |
| A supervising thread died (`processors.died()`) | 503 | 200 |

- **`/livez` means "restart me".** It fails only on in-process state that a restart repairs: a processor given up on, which a fresh process resumes from its tracked position, or a supervising thread that ended without giving up or being stopped. It never touches a store.
- **`/readyz` means "drain me".** It asks whether this instance can serve correct traffic now: the processors given up on, plus a round trip to the event store and to every view store the API reads. Restarting a replica does not bring a store back, and a restart loop across every replica during an outage is worse than every replica sitting unready.
- **Do not add a reachability probe to the lifespan.** A backend that cannot open its store already raises out of `{ProjectName}App()` or `add_view`, and a container restart covers boot ordering.
- **Probe every registered view, not a named backend.** Each view resolves its own infrastructure, so each may hold a connection of its own. Stores that share a datastore are one round trip, and registering a view covers it with no edit here.
- **Collect every failure into one 503 body** rather than stopping at the first. During an outage the operator wants the whole list. `view:` keeps a store apart from the processor of the same name.
- **`head()` and `max_tracked_position()` returning `None` is success.** The store answered and has nothing yet.
- **Close the response model's `status` field** with `Literal["alive", "ready"]`, not `str`, so that a typo in a return value cannot reach a generated client.
- **Projection lag is not a readiness condition.** Keep it a gauge (below); per-request staleness is already the read side's job through `X-Sequence-Position-AtLeast` and 425. A lag threshold flaps under write bursts and can pull every replica at once during a backlog.

Give the routes their own `src/snake_case({ProjectName})/health.py`:

```python
"""Liveness and readiness probes."""

import logging
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, status

from snake_case({ProjectName}).shared import (
    ApiModel,
    Processors,
    {ProjectName}App,
    get_application,
    materialized_position,
)

logger = logging.getLogger(__name__)

router = APIRouter(tags=["infrastructure"])


class HealthResponse(ApiModel):
    """Response body of a successful health probe."""

    status: Literal["alive", "ready"]


def get_processors(request: Request) -> Processors:
    """Return this process's processors from FastAPI request state."""
    return request.state.processors


@router.get("/livez", response_model=HealthResponse, operation_id="livez")
async def livez(
    processors: Annotated[Processors, Depends(get_processors)],
) -> HealthResponse:
    """Report whether this process can still recover on its own."""
    if failed := processors.gave_up() + processors.died():
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, detail=failed)
    return HealthResponse(status="alive")


@router.get("/readyz", response_model=HealthResponse, operation_id="readyz")
def readyz(  # Sync on purpose: every probe blocks on a socket.
    app: Annotated[{ProjectName}App, Depends(get_application)],
    processors: Annotated[Processors, Depends(get_processors)],
) -> HealthResponse:
    """Report whether this instance can serve correct traffic right now."""
    failed = processors.gave_up()
    try:
        app.recorder.head()
    except Exception:
        logger.exception("The event store did not answer")
        failed.append("event_store")
    probed: set[int] = set()
    for name, view in processors.view_stores.items():
        datastore = id(getattr(view, "datastore", view))
        if datastore in probed:
            continue
        probed.add(datastore)
        try:
            materialized_position(view)
        except Exception:
            logger.exception("The store of view %s did not answer", name)
            failed.append(f"view:{name}")
    if failed:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, detail=failed)
    return HealthResponse(status="ready")
```

Include its router **last** in `create_app()`, after every slice's: `app.include_router(health_router)`. `Request`, and any type in a live `Annotated` parameter annotation, is imported at runtime, or FastAPI mistakes `Request` for a query parameter and the route answers 422; see *FastAPI / Pydantic gotchas*. Being operational routes, they keep flat paths and are exempt from *API addressing*.

**`readyz` is `def`, not `async def`, on purpose.** On the event loop a hung socket would stall every request in the process. FastAPI runs a sync handler in the threadpool, so a hung probe ties up one worker thread instead. `livez` stays `async def`; it only reads in-memory state.

**Bound the probe, or the threadpool is no safer than the event loop.** An unreachable Postgres view store makes this route slow, and by a wider margin than it looks: `max_tracked_position` is wrapped in `@retry(max_attempts=10, wait=0.2)`, and each attempt blocks for the connection-pool checkout timeout, `POSTGRES_CONNECT_TIMEOUT`, which defaults to **30s**. The worst case is **that timeout times ten**: minutes at the default, seconds once the timeout is low. The exact figure depends on the deployment, so measure it there. Two things break at the default:

- The container probe times out first, so an opaque timeout replaces the 503 that names the dependency.
- An orchestrator polling every few seconds stacks probes that each pin a threadpool worker for minutes. The pool is finite (AnyIO defaults to 40), so a dependency outage becomes a total outage: the routes that still serve from the event store queue behind dead probes.

So set the connect timeout deliberately in deployment config and size the probe timeout above the resulting worst case. Raise them together or neither.

Alongside the routes, each view's lag is an observable gauge, which tells "healthy" apart from "running but far behind". Create it where the lifespan holds `dcb_app` and `processors`:

```python
def observe_lag(_: CallbackOptions) -> Iterator[Observation]:
    head = dcb_app.recorder.head()
    for name, view in processors.view_stores.items():
        tracked = materialized_position(view)
        if head is not None and tracked is not None:
            yield Observation(head - tracked, {"processor": name})


metrics.get_meter(TRACER_NAME).create_observable_gauge(
    "eventsourcing.processor.lag",
    callbacks=[observe_lag],
)
```

Skip the observation while either position is `None`: the lag is then undefined, not zero. The value is an upper bound, because `head` also counts the event types a view's `topics` filter out. `configure_telemetry()` installs no meter provider, so the gauge exports nothing until the project adds one.

**Cover the 503 in `tests/integration/test_health.py`.** A health route only ever seen to answer 200 is not known to work. Add the file with `health.py`. It registers a policy that raises on the app's own registry, so the real supervisor gives up and the real routes report it:

```python
"""Integration tests for the liveness and readiness probes."""

from typing import TYPE_CHECKING, override

import pytest
from eventsourcing import Tagged
from eventsourcing.pydantic import Decision, DownstreamDcbPolicy
from eventsourcing.utils import get_topic

if TYPE_CHECKING:
    from fastapi.testclient import TestClient


class _Probed(Decision):
    """An event only these tests record."""


class _Poisoned(DownstreamDcbPolicy[Tagged[Decision]]):
    """Fail on every delivery."""

    topics = (get_topic(_Probed),)

    @override
    def policy(self, envelope: Tagged[Decision]) -> None:
        msg = "poisoned"
        raise RuntimeError(msg)


def test_probes_succeed_while_every_processor_runs(client: TestClient) -> None:
    """Both probes answer 200."""
    assert client.get("/livez").json() == {"status": "alive"}
    assert client.get("/readyz").json() == {"status": "ready"}


def test_probes_report_a_processor_given_up_on(client: TestClient) -> None:
    """Both probes name it."""
    app = client.app_state["dcb_app"]
    processors = client.app_state["processors"]
    processors.start(
        "poisoned",
        lambda: _Poisoned(app).process_self(processor_name="poisoned"),
        max_failures=1,
    )

    app.events.append([Tagged(decision=_Probed(), tags=["probe:1"])])
    assert processors.ended.wait(timeout=5)

    for path in ("/livez", "/readyz"):
        response = client.get(path)
        assert response.status_code == 503
        assert response.json() == {"detail": ["poisoned"]}


@pytest.mark.filterwarnings("ignore::pytest.PytestUnhandledThreadExceptionWarning")
def test_only_liveness_reports_a_dead_supervising_thread(client: TestClient) -> None:
    """A thread that ended on its own fails `/livez` alone."""

    def build() -> None:
        raise SystemExit  # Not an `Exception`, so it ends the thread.

    processors = client.app_state["processors"]
    processors.start("dead", build)
    assert processors.ended.wait(timeout=5)

    assert client.get("/livez").status_code == 503
    assert client.get("/readyz").status_code == 200
```

### Projections (materialized views)

- **A materialized view's policy is a `ReadModelPolicy`.** Its `topics` is a tuple of topic strings (`get_topic(EventClass)`), not `Selector` instances. It filters what the subscription pulls before `process_event` is called.
- **`match` on `envelope.decision`, not `envelope`.** `envelope` is a `Tagged[Decision]`; the payload is `envelope.decision`. Keep a `case _:` wildcard even though `topics` already filters — `match` is exhaustive-by-branch, not exhaustive-by-topics.
- **Every `process_event` branch must persist the tracking position**, whether or not the view changed: through the view method that takes `tracking`, or with `self.read_model.insert_tracking_info(tracking)`. `wait_for_tracked_position` polls `max_tracked_position`, which only advances when something records that `TrackingInfo`; a branch that forgets it makes a later wait for that event time out.
- **Tracking uniqueness is enforced by the recorder**, not the policy — recording a position that is not greater than the last one raises `IntegrityError` from `eventsourcing`. Use strictly increasing positions across events in a test.
- **Set `default_context_name` on the policy.** It picks prefixed env vars and (for database-backed recorders) table names; the default is the class's own `__name__`.

### Testing DCB code

- GWT test helpers: `from eventsourcing.testing.slices import given`, then `given(*Tagged).when(slice_instance).then(*Tagged)`. `then` compares `Tagged` instances, not classes.
- **GWT is lazy.** `when()` only checks the boundary. The slice runs when `then()` or `then_raises()` is called, so a specification that stops at `when()` tests nothing. A refusal is `given(prior).when(slice_).then_raises(CartFull)`, and a query slice ends in `.then()`, which runs it and returns it: `view = given(prior).when(CartSlice(cart_id)).then()`. An instance runs once, so build a new one for each specification.
- **`then(*expected)` only compares `.decision` and `.tags`** — it deliberately ignores the auto-generated `.event_id` and the metadata of each `Tagged`. There is no `when.collected` to read back. A value the slice would generate itself, such as a timestamp, makes the expected event unpredictable, so pass it to the slice as a constructor argument, as a route passes a minted id.
- **`given`/`when` only drive command and query slices** — they dispatch through `@event`-decorated handlers on the object passed to `when()`. A policy is driven by `process_event` instead, so test it by constructing it and calling `process_event(envelope, TrackingInfo(context_name, position))` yourself. No `EventProcessor`, no background thread. Build a view's policy with the slice's `create_policy()` and assert on its `read_model`. Build an automation's policy over a `{ProjectName}App()`, append the trigger and its history to that application first, and assert on what it records. `process_event` alone sets no causation id, and an automation's `command_metadata()` mints a fresh correlation id; the processor supplies the trigger's.
- **Seed integration histories with `dcb_app.events.append([...])`, not by driving other slices.** Passing raw `Tagged` events keeps a slice's tests independent of other slices' validation rules, and permits histories a slice would legitimately refuse to emit. Omit `cb`/`after` to get an unconditional append (`DcbEventStore.append` builds a `DcbAppendCondition` only when one is given). Tags must still satisfy Selector tags ⊆ trigger tags, or the seeded events are silently invisible to the slice under test.
- **This applies to processor-driven suites too** (materialized views, automations). Seed through `dcb_app`, the shared `{ProjectName}App` that the processors subscribe to over the in-memory store. `append()` returns the `int` position to pass straight to `wait_for_tracked_position`, and because an append with neither `cb` nor `after` is unconditional, repeated seeds into the same entity's tags all succeed.
- **Wait on the *view*, not the processor.** A view is in the lifespan's state under its own key, and tracks under the application's context name: `client.app_state["snake_case({SliceName})_view"].wait_for_tracked_position({ProjectName}App.default_context_name, position, timeout=5)`. An automation tracks in the event store under its registered name: `dcb_app.recorder.wait_for_tracked_position("snake_case({AutomationName})", position, timeout=5)`, and its command's events land in the same append as that position, so they are there once the wait returns. Both raise `TimeoutError` on expiry, and `timeout` is keyword-only.
- **`Tagged.metadata` and `.event_id` round-trip through the store**, so a seed can set `metadata={"correlation_id": ...}` and the policy reads it back off the envelope. The processor sets `correlation_id` and `causation_id` on an automation's events only when the trigger carries a `correlation_id`. Returning the seeded `Tagged` (not just its `Decision`) is what lets a test assert an emitted event's `causation_id == str(seed.event_id)`.
- **Never write into a running processor's view from the test thread.** Calling `view.add_entry(entry, TrackingInfo(context_name, position))` while a processor is subscribed races it, as the processor records the same position for the same event — whichever write loses raises `IntegrityError`, possibly on the processor's thread, where the test does not see it. Seed events and let the processor project them.
- **`app.events.read()` returns an iterator of `Tagged` events**, not an object with an `.envelopes` attribute. Iterate it directly to assert on recorded events.
- **Each seeded fact is a fixture, declared in the test signature** — not a helper called from the test body. Fixtures compose (a richer history depends on a simpler one), ids get their own fixtures so arrangement and request body share one value, and each returns its `Decision` so the test can assert against what it arranged. This also makes ordering structural: pytest resolves the graph before the body runs.
- **`repository.save()` is not a seeding API** — it takes a `Perspective` and derives an append condition from its `consistency_boundary()`/`last_known_position`. `app.events` is the `DcbEventStore`; that is the seeding primitive.
- **Reach the app under test through the `dcb_app` fixture**, which reads `client.app_state["dcb_app"]`, not `client.app.state` — the latter is a `State()` built in `Starlette.__init__` that never receives lifespan state and raises `AttributeError`.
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
