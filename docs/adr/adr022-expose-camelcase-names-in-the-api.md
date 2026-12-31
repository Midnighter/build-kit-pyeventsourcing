# ADR022 - Expose camelCase names in the API

- Date: 2026-12-27
- Status: ACCEPTED
- Author: Moritz E. Beber

## Decision

A generated project's HTTP API spells every field name as `slice.json` does, which is camelCase: request bodies, responses, path and query parameters, and so `docs/openapi.json`. Python code, slices, boundary tags and event `Decision` classes keep snake_case names. The shared runtime module `api.py` provides `ApiModel`, a Pydantic base class whose alias generator maps each snake_case field to its camelCase name, and every request and response model subclasses it. Path and query parameters declare `Path` and `Query` aliases.

## Context

camelCase is the convention for JavaScript and JSON, so request and response bodies follow it. Their clients, such as the screens the eventmodelers.ai UI kit builds, are written in JavaScript. Path and query parameters carry the same fields as the bodies, such as the id of the entity a command acts on, so they use the same names.

Until this decision the build skills took their data fields from `slice.json` but wrote them in snake_case, "even if slice.json uses camelCase". Request and response models subclassed Pydantic's `BaseModel` with snake_case fields, paths read `/licences/{licence_id}/cancel`, and the command response of ADR011 returned `event_ids`. course-subscriptions-app, the project the kit was generalized from, uses the same snake_case names.

The eventmodelers.ai CLI 2.1.7 installs a shared `ui-contract` skill into every stack. When a build runs with handover on, that skill publishes the endpoint's OpenAPI operation as the slice's UI contract and sets the slice to `Waiting`. Its Step 1.4 requires that "the request-body / response property names must equal the command's / read model's `fields[]`" and calls a mismatch an implementation bug. snake_case names broke that rule for every field name with more than one word.

Pydantic validates every body (ADR004), and FastAPI generates the spec from those models and from the route's parameters (ADR005). An alias therefore changes the name in the JSON, in the URL and in the spec without changing the name in Python: with `alias_generator=to_camel`, the spec and the responses show `productId` and `eventIds`, while `body.model_dump()` still returns the snake_case keys a slice accepts, and `Path(alias="cartId")` names the parameter `{cartId}`. The UI contract script, `.build-kit/lib/ui_contract.py` (e25e157), takes the route's operation from `docs/openapi.json` and refuses to print a contract whose names differ from the slice's command or read model. For a command it counts the path parameters among the command's fields, so a body or a path that drifts from `slice.json` fails the build.

## Options

1. (SELECTED) camelCase names in the API through Pydantic aliases, snake_case in Python
2. Keep snake_case names in the API and accept `snake_case(field)` as a match

### Option 1 (SELECTED): camelCase names in the API through Pydantic aliases, snake_case in Python

`ApiModel` sets `alias_generator=to_camel`, `validate_by_name=True` and `validate_by_alias=True`. Every request and response model subclasses it, nested ones and `CommandResponse` included, so `event_ids` reaches the client as `eventIds`. Where `to_camel` gives a different name from `slice.json`, such as `itemID`, `SKU` or `is_2fa_enabled` (which becomes `is2FaEnabled`), the field sets an explicit `Field(alias=…)`. Path templates hold the `slice.json` name and handlers keep snake_case, as in `"/licences/{licenceId}/cancel"` with `licence_id: Annotated[str, Path(alias="licenceId")]`, and a query parameter declares `Query(alias="checkIn")`. A dependency that reads the same parameter declares the same alias. Routes pass `body.model_dump()` to the slice, never `model_dump(by_alias=True)`. Event `Decision` classes get no aliases, because they are stored data, not the public API, and aliasing them would change what the event store writes. Integration tests send and assert camelCase keys; acceptance tests never touch JSON.

#### Consequences

- Adopted because: request and response bodies follow the camelCase convention of JavaScript and JSON, which their clients expect.
- Adopted because: a field has one name everywhere in the API, the same in the path, the query and the body.
- Adopted because: `docs/openapi.json` and the UI contract use the names of the board's `slice.json`, as the shared `ui-contract` skill requires, so the UI kit sees the same names as the event model.
- Adopted because: slices, boundary tags, events and acceptance tests keep their Python names, since only the names in the API change.
- Adopted because: the event store keeps writing the same field names, so events already stored stay readable.
- Adopted because: one base class gives every model its aliases, so no slice has to remember a setting.
- Adopted despite: with an alias generator, pyrefly no longer reports a missing or misspelled argument to a model's constructor, so only a test that runs the route catches one.
- Adopted despite: `validate_by_name` lets routes and tests construct models with Python names, but it also makes the API accept snake_case request keys that the spec never shows.
- Adopted despite: a name that `to_camel` spells differently from `slice.json` needs an explicit alias, and only the UI contract script catches a missing one.
- Adopted despite: a dependency that reads a path parameter without its alias gets it from the query string instead, so an ownership check that drops the alias passes for a caller who appends `?student_id=<their own id>`.
- Adopted despite: every field has two names, and the existing integration test templates and examples change to camelCase keys.

### Option 2: Keep snake_case names in the API and accept `snake_case(field)` as a match

The API keeps its snake_case names, and the kit's UI contract counts a snake_case property as a match for the camelCase `slice.json` field it derives from.

#### Consequences

- Rejected because: JSON bodies would not follow the camelCase convention of JavaScript and JSON.
- Rejected because: the published contract would disagree with `slice.json`, which the shared `ui-contract` skill calls an implementation bug, and the UI kit would build against names that differ from the board's.
- Rejected despite: the generated API, the spec and every test would stay unchanged, and each field would keep one name.
- Rejected despite: the mismatch only matters for builds that run with handover on.

## Supporting Material

- Commit 496813d, expose camelCase names in the API https://github.com/Midnighter/build-kit-pyeventsourcing/commit/496813d94e2fc33676f3169bf8f20f87aac9ce6d
- *API names* in the project guidance at 496813d https://github.com/Midnighter/build-kit-pyeventsourcing/blob/496813d94e2fc33676f3169bf8f20f87aac9ce6d/templates/build-kit/CLAUDE.md
- Commit e25e157, publish UI contracts from `docs/openapi.json` https://github.com/Midnighter/build-kit-pyeventsourcing/commit/e25e157fe184799fe34124ab3200493e38a0cfdb
- The shared `ui-contract` skill in the eventmodelers.ai CLI 2.1.7 https://github.com/Nebulit-GmbH/Eventmodelers-Build-Kits/blob/v2.1.7/eventmodelers-cli/shared/skills/ui-contract/SKILL.md
- Google JSON Style Guide, which requires property names to be lower camel-cased ASCII strings https://github.com/google/styleguide/blob/577f395ca4c30868313a6b234e582129d88d68f8/jsoncguide.md
- Microsoft Azure REST API Guidelines, "DO use camel case for all JSON field names" https://github.com/microsoft/api-guidelines/blob/15c12663c363250bea4d60aa054e81466a1f0106/azure/Guidelines.md#json-field-name-casing
- course-subscriptions-app's integration tests, reading `event_ids` from command responses https://github.com/Midnighter/course-subscriptions-app/blob/f9e48e792c0baff1d190b82347ab313037a3b0d2/tests/integration/test_metadata.py
