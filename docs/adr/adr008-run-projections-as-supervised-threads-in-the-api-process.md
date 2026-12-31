# ADR008 - Run projections as supervised threads in the API process

- Date: 2026-08-11
- Status: SUPERSEDED
- Superseded by [ADR028 - Place each event processor where its state lives](adr028-place-each-event-processor-where-its-state-lives.md), 2026-12-28: Runs in-memory processors in the API and durable processors always in a worker, each over its own application.
- Author: Moritz E. Beber

## Decision

Every projection, whether a materialized view or an automation, runs as a runner thread inside the API process, subscribed to the one shared `{ProjectName}App` that the routes write through. One process-wide `ProjectionSupervisor` watches all runners from a single watchdog thread and rebuilds a dead runner over the same view, so the view stays the stable object that routes and tests hold.

## Context

Until this decision the skills built every projection on the library's stock `ProjectionRunner`, which takes an application class and constructs its own `DcbApplication`. The materialized-view reference said so openly: the central-application pattern "does not apply here", and the runner-owned application stays "until that gap is closed separately". Under the default in-memory (POPO) store, that private application is a separate store. A materialized view never saw the writes made through the routes, and an automation never saw its trigger, nor the event its own command emitted, so its ledger never drained.

The eventsourcing 10.0 alpha the kit targeted constrained where a projection could run. It shipped no multiprocessing runner. POPO subscriptions are process-local, because `POPOApplicationRecorder` keeps its listeners as `threading.Event` objects in process memory. Cross-process subscription was possible only on Postgres through `LISTEN`/`NOTIFY`, and nothing implemented it. A projection that has to see the routes' writes under POPO therefore has to live in the routes' process, and so does any in-memory view a route reads.

John Bywater, the library's author, had advised running projections as a separately deployed process, with starting them in FastAPI's `lifespan` as the fallback when one process must do everything (see Advice). The kit took that fallback to keep the infrastructure simple for a new project and to keep in-memory views readable by the routes.

The runner itself had two traps. `BaseProjectionRunner.__exit__` always calls `self.app.close()`, which is harmless under POPO but closes a Postgres connection pool that cannot be reopened. And one unhandled exception in `process_event` ends the processing thread for good, with the error hidden in a private attribute until the next `wait()`, `run_forever()` or `__exit__`, which leaves a view silently stale.

## Options

1. (SELECTED) Supervised runner threads in the API process over the shared application
2. Projections in a separate worker process
3. The stock `ProjectionRunner` with its own application

### Option 1 (SELECTED): Supervised runner threads in the API process over the shared application

A shared-runtime module, `projection.py`, written once per project, holds two pieces. `SharedAppProjectionRunner` subclasses `BaseProjectionRunner`, which accepts an already-built application, projection and tracking recorder, and overrides `__exit__` so it never closes the application it was handed. `ProjectionSupervisor` owns one watchdog thread that probes every registered runner with `run_forever(timeout=0)` and rebuilds a dead one by calling its registered factory again.

Each slice exposes two factories. `create_view()` builds the view once per process; `create_runner(app, view)` builds a runner over the shared application and that view, and may be called on every restart. The FastAPI lifespan enters the application first and the supervisor after it, so every runner stops before the store it reads from closes. The lifespan yields the view, never the runner, because the supervisor may replace the runner at any moment.

The supervisor follows four rules:

- A restart resumes where the dead runner stopped. Tracking is committed atomically with each view change, so the new runner subscribes at the view's `max_tracking_id`, and an automation's `create_runner()` runs `drain()` again to re-fire orphaned ledger entries.
- Restarts are counted by position. If `max_tracking_id` advanced since the last death, the counter resets; if not, the same poison event is failing again and the counter grows. Past `max_restarts` the runner stays dead and is reported through `supervisor.failures()`, which the health route turns into a 503.
- `process_event` gets no blanket `try/except`, because skipping an event makes the view diverge from the log for good while health checks still pass. A frozen view at a known position is honest; one that skipped an event is silently wrong.
- The watchdog is a thread, not an asyncio task, because tearing down a runner makes two unbounded `Thread.join()` calls and can block on a dead database socket. On the event loop that would stall every request; on a thread it delays one projection. Health routes only report and never restart a runner, so they stay free of side effects.

#### Consequences

- Adopted because: a projection subscribes to the same store the routes write to, so materialized views update and an automation's command loop closes, including under the in-memory default.
- Adopted because: it needs nothing the library did not ship, since threads were the only way to consume a subscription under POPO.
- Adopted because: a projection that dies is restarted from its own tracking position without losing or replaying events, and one that keeps failing on the same event stops and is reported rather than skipping it.
- Adopted because: routes and tests depend on the view, which outlives every runner, so a restart never leaves a stale reference behind.
- Adopted because: adding a projection costs one `create_view()`, one `register(...)` call and one key in the lifespan state; there is one supervisor and one application per process.
- Adopted despite: the `__exit__` override reaches into four private attributes (`_stop_thread`, `_subscription`, `_processing_thread`, `_thread_error`) of an alpha library, so every library upgrade must be audited in that one module, guarded by a unit test that fails if exiting a runner closes the application.
- Adopted despite: projections share the API process's lifecycle and interpreter, so a projection backlog competes with request handling, and every API process runs every projection.
- Adopted despite: an event a materialized view cannot process halts that view. The supervisor restarts it, but each restart fails on the same event, and past `max_restarts` the view stays frozen and the process reports itself unhealthy until someone fixes the code or the data. Automations are spared this: their guard around the command catches a failing command, so tracking advances, and the entry is retried up to `MAX_ATTEMPTS` (3 by default) and then parked in the ledger while the automation moves on.
- Adopted despite: the write side and each view are now configured separately, so moving a view to Postgres also means moving the event store, which `ProjectionRunner` had coupled through one `env` mapping.

### Option 2: Projections in a separate worker process

Projections run in their own process, deployed, supervised and monitored apart from the API, and subscribe to the event store's database directly. The API serves commands and reads views the worker maintains.

#### Consequences

- Rejected because: a new project would need a second process to deploy and operate, plus a durable event store both processes share, before its first projection works; the kit wanted the simplest infrastructure for getting started.
- Rejected because: in-memory views live in the worker's memory, so routes in the API process cannot read them, and the in-memory default would stop working for materialized views.
- Rejected because: under POPO the worker could not subscribe to the API's writes at all, since in-memory subscriptions are process-local.
- Rejected despite: projections would get their own lifecycle and resources, so a backlog or a dead projection would not compete with request handling, and the API could scale without running every projection in every replica.
- Rejected despite: it is the deployment model the library's author recommended.

### Option 3: The stock `ProjectionRunner` with its own application

Each projection runs under the library's `ProjectionRunner`, which takes an application class, a projection class and a view class, and builds all three itself from one `env` mapping. This is how the skills built projections before this decision.

#### Consequences

- Rejected because: the runner constructs a private application with `application_class(env=env)`. Under POPO that is a separate in-memory store, so a materialized view never sees the routes' writes, and an automation never sees its trigger or the event its own command emits.
- Rejected because: it calls `projection_class(view=view)` and passes nothing else, so an automation cannot be handed the command port it needs to reach the write side.
- Rejected because: it offers no restart, so a projection whose thread dies stays silently stale.
- Rejected despite: it is the library's own runner and needs no override reaching into private attributes; closing the application on exit is correct when the runner owns it.
- Rejected despite: one `env` mapping configures the event store and the view together, so they cannot drift apart.

## Advice

- Run projections as a separately orchestrated process, supervised and monitored as its own unit of deployment: the newer subscriptions pull directly from an application's database, so processes can be decoupled, and a projection runner exits when it hits an error in its policy. If one process must do everything, start the projections in FastAPI's `lifespan`. - John Bywater, author of the eventsourcing library, 2026-07-07

## Supporting Material

- Commit 9cda312, "feat: operate projection runners with threads", which rewrote the materialized-view reference and the automation skill around `SharedAppProjectionRunner`, `ProjectionSupervisor` and the split `create_view()`/`create_runner()` factories. https://github.com/Midnighter/build-kit-pyeventsourcing/commit/9cda312c337052b59493c2dcc76fefed00d6ebcf
- Commit c1eac22, "docs: clean up the instructions", the same day, which added the *Projection runners* and *Supervising projections* sections to the kit's `CLAUDE.md`. https://github.com/Midnighter/build-kit-pyeventsourcing/commit/c1eac22a85c13625e62c6e5b11e52290cf67ba47
- Commit 3a7ee24, "fix: close two gaps an end-to-end demo build exposed", which added the rule to enter every runner as it is built, because exiting a never-entered subscription raises `ProgrammingError`. https://github.com/Midnighter/build-kit-pyeventsourcing/commit/3a7ee247df39679181d441b7a8602f29a81027e5
- Commit 884d9eb, "feat: add routes for /livez and /readyz plus auth", which split the health route the supervisor reports through. https://github.com/Midnighter/build-kit-pyeventsourcing/commit/884d9eb8260f37389c0f54ad5171bb721657805b
- eventsourcing 10.0.0a7 source: `ProjectionRunner` constructs its own application with `application_class(env=env)`, and `BaseProjectionRunner.__exit__` calls `self.app.close()`. https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0a7/eventsourcing/projection.py#L170-L390
- eventsourcing 10.0.0a7 source: `POPOApplicationRecorder` keeps its subscription listeners as in-process `threading.Event` objects. https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0a7/eventsourcing/popo.py#L105-L115
