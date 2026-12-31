# ADR020 - Split health checks into /livez and /readyz

- Date: 2026-08-16
- Status: ACCEPTED
- Author: Moritz E. Beber

## Decision

Generated projects replace the single `/healthz` route with two probes in their own `health.py` router. `/livez` answers "restart me": it fails only on in-process state that a restart repairs, which is a projection past `max_restarts` or a dead supervisor watchdog. `/readyz` answers "drain me": it fails on those same terminal failures and also when the event store or any registered projection's store does not answer a round trip.

## Context

Since 9cda312 (2026-08-11) the kit runs projections as threads under one process-wide `ProjectionSupervisor` (ADR008), and a `/healthz` route turned `supervisor.failures()` into a 503. On 2026-08-13, ae03f5a and aeb3b36 made that route a closure in `create_app()`, added by whichever slice registers the project's first supervisor, because a supervisor that nobody can observe is a projection that can die unnoticed.

One probe gives an orchestrator one signal, but the orchestrator has two remedies with different triggers. It restarts a process that fails liveness and takes an instance out of traffic when it fails readiness. `/healthz` could not tell these cases apart, and it missed two failures completely. When a store went down, `/healthz` still answered 200, because `failures()` only records projections that died. When the watchdog thread itself died, `failures()` stayed empty for good, because nothing was left to record a death.

Restarting a replica does not bring a store back. If store reachability counted as liveness, an outage would put every replica into a restart loop. That is worse than every replica sitting unready until the store returns. On the other side, a projection past `max_restarts` recovers on restart: a fresh process rebuilds the runner from `max_tracking_id`.

The same commit added authentication to the kit. The probes stay unauthenticated, because a probe that needs a credential reports the credential's health.

## Options

1. (SELECTED) Two probes, `/livez` and `/readyz`, in `health.py`
2. Keep the single `/healthz`

### Option 1 (SELECTED): Two probes, `/livez` and `/readyz`, in `health.py`

`/livez` is `async def`, reads only in-memory state and never touches a store. It returns 503 when `supervisor.failures()` is non-empty or `supervisor.is_watching()` is false. `/readyz` returns 503 for the same terminal failures, and also when the event store's `head()` or `max_tracking_id()` on a registered projection's tracking recorder raises. It iterates `supervisor.tracking_recorders()` and deduplicates recorders that share a datastore, so registering a new projection covers it with no edit to the probe. It collects every failure into one 503 body, with projection stores keyed `view:<name>`, so an operator sees the whole list during an outage. A `None` position counts as success: the store answered and has nothing yet.

`/readyz` is a sync `def` on purpose. Its probes are blocking socket I/O, so FastAPI runs it in the threadpool, and a hung socket ties up one worker instead of the event loop. Both routes live in their own module with a router tagged `infrastructure`, included last in `create_app()`, and their response model's `status` is `Literal["alive", "ready"]`.

Three related rules came with the split. The lifespan gets no reachability probe at startup: a store that cannot be opened already raises out of `{ProjectName}App()`, and a container restart covers boot ordering. Projection lag stays an observable gauge, not a readiness condition: the read side already handles per-request staleness with `X-Position-AtLeast` and 425 (ADR015), and a lag threshold would flap under write bursts and could pull every replica at once. The probes stay unauthenticated.

#### Consequences

- Adopted because: each failure triggers the remedy that fixes it. A terminal projection failure or dead watchdog restarts the process, and a store outage drains the instance without restarting it.
- Adopted because: two failures that `/healthz` missed now show up: a dead watchdog fails `/livez`, and an unreachable event store or projection store fails `/readyz`.
- Adopted despite: `/readyz` is only as fast as the store client gives up. `max_tracking_id` retries 10 times, and each attempt waits up to `POSTGRES_CONNECT_TIMEOUT`, which defaults to 30s. A stopped Postgres held one probe for 2m01s and pinned a threadpool worker that whole time. That turned a dependency outage back into a total outage, which the split exists to prevent. Deployments must set the connect timeout and the probe timeout together: 2bae48a later set 1s in the compose template, and the same probe then answered 503 in 5.8s.
- Adopted despite: the routes no longer fit as a closure in `create_app()`, so the shared runtime gains a tenth module, `health.py`, that every skill's Step 0 checks for.

### Option 2: Keep the single `/healthz`

Leave the route as ae03f5a and aeb3b36 made it: a closure in `create_app()`, added with the project's first supervisor, that answers 503 when `supervisor.failures()` is non-empty and 200 otherwise.

#### Consequences

- Rejected because: one probe cannot tell an orchestrator which remedy to apply. Adding store checks to it would restart every replica during a store outage, and leaving them out keeps the outage invisible.
- Rejected because: it reports nothing once the watchdog thread dies, since `failures()` stays empty when nothing is left to record a death.
- Rejected despite: it was one route and one URL to configure, and it fit as a closure in `create_app()` without a shared module of its own.

## Supporting Material

- Deciding commit, 884d9eb "feat: add routes for /livez and /readyz plus auth" (2026-08-16): https://github.com/Midnighter/build-kit-pyeventsourcing/commit/884d9eb8260f37389c0f54ad5171bb721657805b
- The rationale and condition table as decided, in *Supervising projections* → *The `/livez` and `/readyz` routes*: https://github.com/Midnighter/build-kit-pyeventsourcing/blob/884d9eb8260f37389c0f54ad5171bb721657805b/templates/root/CLAUDE.md
- The `/healthz` it replaced, introduced with the supervisor in 9cda312 and given an owner in ae03f5a and aeb3b36: https://github.com/Midnighter/build-kit-pyeventsourcing/commit/9cda312c337052b59493c2dcc76fefed00d6ebcf, https://github.com/Midnighter/build-kit-pyeventsourcing/commit/ae03f5ac59b91ae8fa2a12f5f64233743e551b94, https://github.com/Midnighter/build-kit-pyeventsourcing/commit/aeb3b3667247f596339413badb8fd74ff86e2401
- The compose healthcheck and the 1s connect timeout that bound `/readyz` to 5.8s, 2bae48a: https://github.com/Midnighter/build-kit-pyeventsourcing/commit/2bae48ac56eecabfa8888e0d502a83d3ae946ee5
- The measurements behind 2bae48a (2m01s at the default timeout, 5.8s at 1s), recorded in the `compose.yaml` comments of that commit: https://github.com/Midnighter/build-kit-pyeventsourcing/blob/2bae48ac56eecabfa8888e0d502a83d3ae946ee5/templates/root/compose.yaml
