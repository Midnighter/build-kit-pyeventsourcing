# ADR021 - Leave authentication to each project behind a stub

- Date: 2026-08-16
- Status: ACCEPTED
- Author: Moritz E. Beber

## Decision

The build kit ships no authentication code. A generated project writes its own `auth.py` the first time a slice's screen names an actor to enforce: one `Principal` model, one `parse_token` that reads a fake bearer token, and one `require_*` dependency per actor lane on the board. `parse_token` is the only thing a project changes when it adopts real token verification, and choosing that verification is left to the project.

## Context

An event model draws every screen in an actor's lane, so the board already says who may call each slice. A route that ignores its lane lets any caller drive any command or read any view, such as a student unsubscribing somebody else. The gap is invisible, because an unguarded route answers 201 or 200 to anyone, and the kit had no notion of lanes, so every slice built from it had the gap.

The routes need little from a credential: who the caller is, whether it is a person or a service, and which scopes it holds. How a credential proves this depends on the deployment, from a JWT verified against an identity provider to whatever an upstream system sends with a webhook, and the lanes differ per board. The kit can know neither. It can still put a stub in place, which prompts adopters of the kit to consider authentication and authorisation as early as possible. The caller's identity must also reach the event log, which the envelope metadata (ADR018) allows as two more keys in `metadata.py`, seeded by the auth dependency beside `MetadataMiddleware` and `{ProjectName}App.do`.

## Options

1. (SELECTED) A per-project `auth.py` with a fake token behind one swap surface
2. Keep the prior state: routes enforce no actor
3. Adopt a policy engine such as Casbin, Oso or OPA

### Option 1 (SELECTED): A per-project `auth.py` with a fake token behind one swap surface

`auth.py` is shared runtime written once per project, deferred to first use like `projection.py` and `health.py` (ADR010), and created by the first slice whose screen names an actor, as a `chore:` commit before the slice. There is no reference file to copy, because its contents follow the board's lanes. The kit describes its shape instead:

- One `Principal` with `principal_id`, `principal_type` and scopes. The key is `principal_id`, not `user_id`, because machine callers such as a webhook have no person behind them. `principal_type` is a project-level `user`/`service` enum, since OAuth2 standardises no such claim. Two keys rather than one composite string keep both queryable in the `jsonb` column.
- One `parse_token`, the entire swap surface. It splits a fake token, such as course-subscriptions-app's `<id>|<type>|<scopes>`. Verifying a JWT later changes that one function and no route, test or dependency.
- One `async def` generator that seeds the principal into metadata with `put_metadata_in_context`. A sync dependency runs in the threadpool on a copied context, so the events would be recorded with no principal and nothing would fail.
- One `require_*` dependency per lane, wired through the route decorator's `dependencies=[...]` so the handler never sees the `Principal` (ADR005). An ownership rule declares the path parameter itself and compares it with the token's id.
- `HTTPBearer(auto_error=False)`, so a missing header is a 401 with a `WWW-Authenticate` challenge rather than FastAPI's 403. 401 means not identified, 403 means identified and refused.

The build skills derive each slice's rule from the screen lane in its `slice.json` before writing the route. A slice with no actor on the board leaves its route open and says so in the docstring. Every guarded route gets a 401 test without a token and a 403 test as the wrong actor, with the state seeded that would have made the command succeed. An automation's events carry no principal, because a projection thread has no caller, and `causation_id` leads back to the event that does. `/livez` and `/readyz` stay unauthenticated (ADR020).

#### Consequences

- Adopted because: each route enforces the lane the board draws for it, and a rule that does not trace back to a lane is a rule the business never asked for.
- Adopted because: each project chooses its real verification and changes one function to adopt it, with no edit to slices, routes or tests.
- Adopted because: every event a caller causes names that caller, through metadata alone, with no event schema change and no slice touching metadata.
- Adopted despite: there is no code to copy, so each project writes `auth.py` from prose and the traps it describes, such as the sync dependency, are easy to fall into.
- Adopted despite: a project that never replaces `parse_token` accepts any well-formed fake token, and nothing in the kit forces the replacement.
- Adopted despite: a missing `auth.py` is as invisible as missing rules were, so every build skill's Step 0 has to check for it, and the slice-scope check (63f5496) refuses a slice commit that creates `auth.py` while letting one add a `require_*` dependency to it.

### Option 2: Keep the prior state: routes enforce no actor

Slices are built without regard to the screen's lane, and every route answers any caller.

#### Consequences

- Rejected because: any caller can drive any command or read any view, including acting on somebody else's account.
- Rejected because: events record no caller, and a principal cannot be added afterwards to events already written.
- Rejected despite: it needs no shared module, no test fixtures and no extra tests per route.

### Option 3: Adopt a policy engine such as Casbin, Oso or OPA

Express the actor rules as policies evaluated by a dedicated engine rather than as FastAPI dependencies.

#### Consequences

- Rejected because: the board's lanes give a handful of rules, and an engine pays for itself only when roles multiply beyond the lanes, policy must change without a redeploy, there is multi-tenancy or permission inheritance, or authorisation needs its own audit log apart from the event log.
- Rejected because: it moves policy out of reach of ruff, pyrefly and pydoclint, costs a full lock-file regeneration, and still leaves the ownership rule written by hand.
- Rejected despite: it would keep policy in one place, separate from the routes.

## Supporting Material

- Deciding commit, 884d9eb "feat: add routes for /livez and /readyz plus auth" (2026-08-16): https://github.com/Midnighter/build-kit-pyeventsourcing/commit/884d9eb8260f37389c0f54ad5171bb721657805b
- The rationale as decided, in *Authentication and authorisation*: https://github.com/Midnighter/build-kit-pyeventsourcing/blob/884d9eb8260f37389c0f54ad5171bb721657805b/templates/root/CLAUDE.md
- The metadata reference restored with the principal keys, f7a112c: https://github.com/Midnighter/build-kit-pyeventsourcing/commit/f7a112c4d6e94abfe9425cd71fecd5f95ed98b4c
- The slice-scope check that keeps creating `auth.py` out of slice commits, 63f5496: https://github.com/Midnighter/build-kit-pyeventsourcing/commit/63f5496aa63fd8b3d451854e9e4b7608ebd687cc
- RFC 6749, The OAuth 2.0 Authorization Framework, which distinguishes grants but standardises no principal type: https://web.archive.org/web/20261230234352/https://www.rfc-editor.org/rfc/rfc6749.txt
- RFC 7235, HTTP/1.1 Authentication, which requires a `WWW-Authenticate` challenge on a 401: https://web.archive.org/web/20261208041227/https://www.rfc-editor.org/rfc/rfc7235.txt
- Origin in course-subscriptions-app, "chore: add a fake principal behind the API", with the fake `auth.py`: https://github.com/Midnighter/course-subscriptions-app/commit/8e2e861ea82e62ea58309e0cd724889eab8f0093
- "feat: enforce the board's actor rules on the seven routes": https://github.com/Midnighter/course-subscriptions-app/commit/47f06d984e59056fa5e1245b377a0bb57e5ce724
- "docs: teach the kit to build slices with their actor rules": https://github.com/Midnighter/course-subscriptions-app/commit/911c497bedfaeda37104e82f9de352a78f5e064b
