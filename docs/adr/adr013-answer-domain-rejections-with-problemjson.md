# ADR013 - Answer domain rejections with problem+json

- Date: 2026-08-12
- Status: PROPOSED
- Author: Moritz E. Beber

## Decision

Command slices raise typed domain errors, subclasses of one base class in the shared runtime, instead of untyped `ValueError`s. One exception handler registered in `create_app()` answers them as `application/problem+json` (RFC 9457) with `409 Conflict`. `422` stays for request bodies that fail Pydantic validation. The kit has deferred this change and has not adopted it yet.

## Context

The state-change skill has two parts that disagree. Its *Error mapping* table promises `409 Conflict` for a "domain conflict class (e.g. duplicate)". Its templates raise `ValueError("already_processed")` from `execute()`, and every route catches `ValueError` and answers `422` with the message string as `detail`. No template defines a domain error class, so every rejection lands on 422 and the promised 409 never appears. Both parts date from the kit's first draft (7b90a21). The integration test template asserts the result: `test_..._twice_returns_422` compares `detail` to `"already_processed"`.

The gap came up when 3058af9 adopted the URL half of Rico Fritzsche's *Rethinking REST API Design* (2026-07-09) as *API addressing*. The error half of the article argues that a business rule refusing a well-formed command is not a malformed request: cancelling a licence that is already cancelled is a conflict, and the body should be machine-readable, with a stable `type` URI the client branches on, rather than prose the client has to match. Collapsing domain rejections and Pydantic shape errors into one 422 hides that difference from clients. The same commit recorded the change in `notes.md` as deferred instead of adopting it, because it is a typed-error refactor that reaches every slice skill, not a change to the response body.

Two questions stay open in `notes.md`. Should `slice.json`, the source of truth for a slice's fields and events, also declare its rejection reasons, or should they stay implicit in `execute()`? Does the slice author write each `type` URI, or is it derived from the error class name?

## Options

1. (SELECTED) Typed domain errors answered by one problem+json handler
2. Keep untyped `ValueError`s flattened to 422

### Option 1 (SELECTED): Typed domain errors answered by one problem+json handler

A domain error base class lives in the shared runtime next to `command.py`. It is created once and never per slice, the same rule as `CommandOutcome`. Each rejection reason becomes a subclass with a stable `type` slug. `create_app()` registers one handler that maps the base class to a `JSONResponse` with `media_type="application/problem+json"`, carrying `type`, `title`, `status`, `detail` and `instance`. Routes declare their problem responses in OpenAPI (`responses={409: …}`), so the `type` URIs become part of the committed `docs/openapi.json`. The `except ValueError` block disappears from the per-slice `routes.py` template.

#### Consequences

- Proposed because: the 409 the *Error mapping* table promises becomes real, and a client can tell a domain rejection from a malformed request by status alone.
- Proposed because: clients branch on a documented `type` URI instead of matching a prose string.
- Proposed because: acceptance tests assert `pytest.raises(LicenceAlreadyCancelled)` instead of `pytest.raises(ValueError, match="already_processed")`, so they check the reason rather than its spelling.
- Proposed because: every route template gets simpler, since one app-level handler replaces a `try/except` per route.
- Proposed despite: it touches the slice, route and test templates in every slice skill, plus `create_app()` and the shared runtime.
- Proposed despite: `type` URIs are a public contract that needs a home, a versioning rule and a decision on who writes them.

### Option 2: Keep untyped `ValueError`s flattened to 422

Slices keep raising `ValueError` with a reason string, and each route keeps translating it to 422 with `detail=str(exc)`.

#### Consequences

- Deferred because: nothing in the generated projects needs it yet, and the refactor spans every slice skill.
- Rejected because: the *Error mapping* table keeps promising a 409 that no template produces.
- Rejected because: domain rejections and request-shape errors share one status, and clients have to match `detail` strings.

## Supporting Material

- `notes.md`, *Deferred: adopt `application/problem+json` for domain rejections*, which lists the five changes that adopting it implies https://github.com/Midnighter/build-kit-pyeventsourcing/blob/3058af92e37b593934ef2e025688ad98ff413dec/notes.md
- Rico Fritzsche, *Rethinking REST API Design*, 2026-07-09 (Internet Archive snapshot of 2026-07-25) https://web.archive.org/web/20260725142021/https://ricofritzsche.me/rethinking-rest-api-design/
- RFC 9457, *Problem Details for HTTP APIs* (Internet Archive snapshot of 2026-05-14) https://web.archive.org/web/20260514123618/https://www.rfc-editor.org/rfc/rfc9457
