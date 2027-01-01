# ADR028 - Place each event processor where its state lives

- Date: 2026-12-28
- Status: ACCEPTED
- Amended by [ADR032 - Restart each event processor by rebuilding it in a supervised loop](adr032-restart-each-event-processor-by-rebuilding-it-in-a-supervised-loop.md), 2026-12-31: Restarts every processor by rebuilding it inside `with` in a supervised loop, and lets the worker retry in place before it exits.
- Supersedes [ADR008 - Run projections as supervised threads in the API process](adr008-run-projections-as-supervised-threads-in-the-api-process.md)
- Amends [ADR007 - Share one process-wide DcbApplication](adr007-share-one-process-wide-dcbapplication.md)
- Author: Moritz E. Beber

## Decision

Each event processor runs where its state can be read and written correctly. In-memory views and ledgers run inside every API process whose routes read them. Postgres views, and automations tracked in a durable event store, always run in a worker process, `python -m <package>.worker`, built from the same image as the API, in development as in production. Every processor over a durable store gets its own application instance from `processor_app()`, which replaces the shared-app runner.

## Context

ADR008 ran every projection as a supervised thread in the API process, over the shared application from ADR007, because eventsourcing 10.0.0a7 offered no way to subscribe across processes under POPO and nothing implemented it on Postgres. John Bywater advised a separate process, with FastAPI's lifespan as the fallback (see Advice). The kit took the fallback.

eventsourcing 10.0.0b5 removes that constraint: subscriptions work at the database level on Postgres and UmaDB, and the docs describe stateless web processes next to worker processes running `EventProcessor`. In our tests of b5 against UmaDB 0.8.7 and Postgres 17, a worker picked up commands written by another process, resumed from its tracked position after a restart, and exited cleanly on SIGTERM.

Routes cannot read an in-memory view held by another process, and the kit keeps supporting in-memory views. A copy in each API replica still honours read-your-writes (ADR015), because each copy tracks its own position against the same global log. State with a single writer must run once per deployment: two processors on one Postgres view failed with a duplicate-key `IntegrityError`, and of two copies of a `DownstreamDcbPolicy` automation, the second died on `IntegrityError` without firing a command twice. The development setup should match production, so where these processors run must not depend on the replica count.

b5 also changed the runner contract. `EventProcessor.close()` closes its upstream application and then its policy, which closes a Postgres view's connection pool for good, as our test confirmed, so the b5 docstring advises a dedicated upstream application per processor. And `run_forever(timeout=0)`, ADR008's health probe, now stops a live processor.

## Options

1. (SELECTED) Run in-memory processors in the API and durable processors always in a worker
2. Keep every processor as a thread in the API process, over the shared application (ADR008, ported to b5)
3. Run durable processors in the API until a deployment has more than one replica
4. Move every processor to worker processes, as the b5 docs describe

### Option 1 (SELECTED): Run in-memory processors in the API and durable processors always in a worker

The backend that the `_VIEW_CLASSES` lookup (ADR023) resolves for a view or ledger decides where its processor runs. On-demand views are computed per request and run nowhere.

| Processor state | Runs in | Copies |
| --- | --- | --- |
| In-memory view or ledger | every API process whose routes read it | one per process, each replaying from the start at startup |
| Postgres view | the worker | one per deployment |
| Automation tracked in a durable event store | the worker | one per deployment |
| Anything, when the event store is in memory | the one process | one |

The last row covers tests and `fastapi dev` without compose: an in-memory event store cannot be shared across processes, so the API runs every processor. With a durable event store, the API starts only its in-memory processors, and no setting changes that. The worker is a plain Python process from the same image, with no HTTP server. It refuses to start on an in-memory event store, exits with status 1 when any processor stops with an error, and stops cleanly on SIGTERM, so the orchestrator's restart policy restarts it. The template `compose.yaml` runs a `worker` service next to `app`, with the same image and environment and `restart: unless-stopped`.

`processor_app(app)` returns a new `{ProjectName}App()` over the same durable store, which the processor may close. Under POPO it returns the shared application, because there is only one in-memory store and closing it does nothing. A route holds a view instance that never processes; in our test it read the rows and `max_tracked_position` a worker wrote. The supervisor stays for in-process processors. It probes `has_been_stopped`, and to restart it closes only the dead processor's upstream and calls `policy.process()` again with a fresh application, never `processor.close()`.

#### Consequences

- Adopted because: in-memory and Postgres views both stay supported, each in a process that can serve it.
- Adopted because: a deployment can scale API replicas without running single-writer processors more than once.
- Adopted because: the compose stack runs processors where production does, so scaling out changes nothing about where they run.
- Adopted because: each durable processor owns the application it closes, so `SharedAppProjectionRunner`, its tripwire test, its reliance on private library attributes, and the lifespan's view-closing order all go.
- Adopted because: it follows the deployment model the library's author recommended and the b5 docs describe, for the processors it can apply to.
- Adopted despite: every project with a Postgres view or a durable automation runs a second process, even with one API replica, and the kit gains a worker entrypoint and a compose service. If the worker is not running, those views and automations stop while the API stays healthy.
- Adopted despite: the worker has no `/livez` or `/readyz` (ADR020), so its health is only whether its process is running. A poison event shows up as a worker that keeps restarting and a growing lag.
- Adopted despite: the supervisor stays for in-process processors, though smaller.
- Adopted despite: each in-memory view replays the whole log in every API replica at startup.

### Option 2: Keep every processor as a thread in the API process, over the shared application

The prior state from ADR008, ported to b5: `SharedAppProjectionRunner` becomes an `EventProcessor` over the shared application that never closes it, and the supervisor keeps running every processor in every API process.

#### Consequences

- Rejected because: with more than one replica, every replica runs every Postgres view and automation, and their copies collide.
- Rejected because: keeping `EventProcessor` from closing the shared application means overriding `close()` around private attributes of a beta library (`_event_processing_thread`, `_unhandled_thread_error`, `_policy`), which every library upgrade would have to audit again.
- Rejected despite: it is the smallest change and keeps one process to deploy.

### Option 3: Run durable processors in the API until a deployment has more than one replica

A `PROCESSORS` setting chooses the split. `all`, the default, runs every processor in the API, which is safe while there is one replica. `in_memory` on the API replicas leaves Postgres views and durable automations to the worker, which compose starts only under an opt-in profile.

#### Consequences

- Rejected because: development and small deployments run durable processors in the API while larger ones run them in a worker, so the setup a project is built and tested on differs from the one it scales to.
- Rejected because: the `app` and `worker` services must agree on the setting. With `in_memory` on the API and no worker running, Postgres views and automations stop without an error.
- Rejected despite: a small project needs no second process, and with the default it runs as before.

### Option 4: Move every processor to worker processes, as the b5 docs describe

The API is stateless and only reads views. Every processor runs in one or more worker processes, and the orchestrator restarts a worker that exits.

#### Consequences

- Rejected because: routes cannot read in-memory views that live in another process, so every view a route reads would have to be durable, and the in-memory default would stop working across processes.
- Rejected despite: the API would become stateless, the in-process supervisor would disappear, and restarts would belong to the orchestrator.

## Advice

- Run projections as a separately orchestrated process, supervised and monitored as its own unit of deployment: the newer subscriptions pull directly from an application's database, so processes can be decoupled, and a projection runner exits when it hits an error in its policy. If one process must do everything, start the projections in FastAPI's `lifespan`. - John Bywater, author of the eventsourcing library, 2026-07-07

## Supporting Material

- eventsourcing 10.0.0b5 docs, *Subscriptions and event processing*: database-level subscriptions, stateless web processes next to worker processes, and the worker's shutdown and restart pattern https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/docs/explanation/subscriptions_and_event_processing.md
- eventsourcing 10.0.0b5 source: the `EventProcessor` docstring advising a dedicated upstream application https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/projection.py#L462-L478
- eventsourcing 10.0.0b5 source: `run_forever()` stopping a live processor on timeout, and `close()` closing upstream and then the policy https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/projection.py#L620-L690
- eventsourcing 10.0.0b5 source: `ReadModelPolicy.close()` closing the read model's infrastructure factory https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/projection.py#L190-L192
- eventsourcing 10.0.0b5 source: `GenericDownstreamDcbPolicy`, whose triggered events are saved atomically with the upstream tracking position https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/projection.py#L195-L213
- psycopg_pool 3.3.4 source: a closed pool raises `PoolClosed` because it "cannot be reused" https://github.com/psycopg/psycopg/blob/c45ab2a76fcc58387f557c5e1903371439aef448/psycopg_pool/psycopg_pool/base.py#L133-L135
