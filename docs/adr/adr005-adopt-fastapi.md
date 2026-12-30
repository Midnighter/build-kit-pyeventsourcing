# ADR005 - Adopt FastAPI

- Date: 2026-08-03
- Status: ACCEPTED
- Author: Moritz E. Beber

## Decision

Every project the build kit generates serves its HTTP API with FastAPI. Slice routes, Pydantic request and response models, the app's lifespan and the API-level tests are all written against FastAPI, and the OpenAPI spec it generates is the project's record of which addresses exist.

## Context

The kit ports the eventmodelers.ai build kit to Python: an autonomous agent builds one slice at a time from a `slice.json` definition exported from an eventmodelers.ai board, on pyeventsourcing 10.0.0a7 (ADR003) with its `pydantic` extra (ADR004). Each state-change slice needs a command endpoint and each state-view slice a read endpoint, so every generated project needs a web framework. Because no person writes the code, that framework's conventions have to be stated in the skills and checkable by tests and pre-commit hooks.

The first commit (7b90a21) lists `fastapi` as an unpinned dependency next to eventsourcing and psycopg. The skills build an `APIRouter` per slice with Pydantic request models. The integration tests use `fastapi.testclient.TestClient`. The project CLAUDE.md records FastAPI and Pydantic gotchas: `Annotated[..., Depends(...)]`, runtime imports for model field types, `with TestClient(app)` for apps with a lifespan. The materialized-view skill starts its projection runner in the FastAPI lifespan.

After that commit the kit came to depend on FastAPI in several more places:

- The lifespan owns the shared application and supervises projection runners on threads (9cda312, ADR008).
- `create_app()` calls `FastAPIInstrumentor.instrument_app(app)`, so route handlers add no telemetry code (4027ab1, ADR009).
- `docs/openapi.json`, generated from the real `create_app()` and committed with each slice, is the source of truth for which addresses exist. Integration tests run the real app through a shared `TestClient` fixture (3058af9, ADR012).
- The production image runs `uvicorn --factory`, and `[tool.fastapi]` names the entry point (0fe4177).
- Pydantic `alias_generator=to_camel` exposes `slice.json`'s camelCase names in the API and the spec (496813d).
- `ui_contract.py` publishes each endpoint's UI contract from that spec (e25e157).

## Options

1. (SELECTED) FastAPI
2. Starlette
3. Sanic, Litestar, Django or Robyn

### Option 1 (SELECTED): FastAPI

FastAPI with Pydantic models for requests and responses, `TestClient` for API-level tests, the lifespan for process-wide state, and the generated OpenAPI spec committed as `docs/openapi.json`.

#### Consequences

- Adopted because: the author already knew FastAPI, so he could judge and correct the code the agent writes.
- Adopted because: it is widely used, so documentation, examples and answers to common problems are easy to find.
- Adopted because: the pyeventsourcing 10.0.0a7 README points to an example project that uses the library with FastAPI.
- Adopted because: it is well supported, so integrations the kit needs exist and are maintained, such as the OpenTelemetry instrumentation it later relied on (ADR009).
- Adopted despite: it has grown into a large dependency and is far from a thin layer on top of Starlette.
- Adopted despite: it does a lot implicitly, so its behaviour has to be learned and written down, as the FastAPI and Pydantic gotchas in the project's CLAUDE.md show.

### Option 2: Starlette

Starlette is the ASGI toolkit FastAPI is built on, considered briefly.

#### Consequences

- Rejected because: it has no request validation and no OpenAPI generation, which are exactly what FastAPI adds on top of it.
- Rejected despite: it is a much smaller dependency with far less implicit behaviour.

### Option 3: Sanic, Litestar, Django or Robyn

Other Python web frameworks with async support, scanned without close study.

#### Consequences

- Rejected because: they were not studied in depth, since FastAPI already met the needs above.

## Supporting Material

- First commit, which builds every slice on FastAPI: https://github.com/Midnighter/build-kit-pyeventsourcing/commit/7b90a21463d760df17b224bb7196a9e1371d6d39
- The committed OpenAPI spec becomes the source of truth for addresses: https://github.com/Midnighter/build-kit-pyeventsourcing/commit/3058af92e37b593934ef2e025688ad98ff413dec
- UI contracts published from that spec: https://github.com/Midnighter/build-kit-pyeventsourcing/commit/e25e157fe184799fe34124ab3200493e38a0cfdb
- pyeventsourcing 10.0.0a7 README, linking the FastAPI and Flask example projects: https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0a7/README.md
- The FastAPI example project, last changed in 2022, built on eventsourcing 9.0.3: https://github.com/pyeventsourcing/example-fastapi/tree/2fd02af623e7b3cd4224ea00ffbadb0ccf001e8b
