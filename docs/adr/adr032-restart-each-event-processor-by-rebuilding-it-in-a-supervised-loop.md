# ADR032 - Restart each event processor by rebuilding it in a supervised loop

- Date: 2026-12-31
- Status: ACCEPTED
- Amends [ADR028 - Place each event processor where its state lives](adr028-place-each-event-processor-where-its-state-lives.md)
- Author: Moritz E. Beber

## Decision

Every event processor, in the API and in the worker, runs under the same supervisor loop. The loop builds the processor, runs `run_forever()` inside `with`, and builds it again with backoff after an error. What a build reuses depends on where the processor's state lives: an in-memory view keeps its policy and view, while a Postgres view and an automation get a new policy each time. The supervisor counts failures by lack of progress in the tracked position. When it gives up, the API turns unready and the worker exits with status 1. This replaces ADR028's restart mechanism and its worker's exit on the first error. The rest of ADR028 stands.

## Context

ADR028 moved durable processors to a worker and kept a supervisor for the in-memory processors in the API. To restart a dead processor, that supervisor closes only the processor's upstream application and calls `policy.process()` again on the same policy. It never calls `processor.close()`, because `close()` also closes the policy, and a Postgres view's connection pool cannot be reopened. The worker has no supervisor: it exits with status 1 on the first error and leaves every restart to the orchestrator.

[ADR030 - Build automations as downstream DCB policies that stop on errors](adr030-build-automations-as-downstream-dcb-policies-that-stop-on-errors.md) lets an automation's processor stop on any error and relies on this supervisor to restart it. Under ADR028, a transient error in one automation would restart the whole worker.

John Bywater advised against restarting a processor without re-instantiating all of it. He recommended running it as a context manager inside a retry loop (see Advice). ADR028's restart reuses a policy that the failed processor ran and skips the library's own release of resources. The b5 docs show the loop he describes: a worker builds the upstream application, the policy and the processor in one `with` block, runs `run_forever()`, and retries after an `OperationalError`.

`EventProcessor` is a `ClosingContextManager`. Its `close()` stops its threads, closes its upstream application and then closes its policy. `ClosingContextManager.__del__` calls `close()` as well. Closing a Postgres view's policy closes its psycopg pool for good. Closing an in-memory view's policy closes a POPO infrastructure factory, whose `close()` does nothing, so the view keeps its rows and its tracked position.

The docs' loop does not fit the kit as it stands. API routes hold an in-memory view, so a loop that constructs a new policy would leave them reading a stale object while a new view replays the whole log. A route that keeps only a Postgres view's `read_model` lets its policy be garbage-collected, and in our tests that reader then found its pool closed. In our tests, a real UmaDB server restart also surfaced as `umadb._umadb.CancelledByServerError`, which is not eventsourcing's `OperationalError`. A loop that retries only on `OperationalError` would let that error end the processor.

In our tests of b5 against UmaDB 0.8.7 and Postgres 17, an in-memory view, a Postgres view and an automation each ran under the loop this record adopts. An injected error in each, and then a real UmaDB server restart, led to rebuilds that caught up. The in-memory view stayed the same object and kept its rows. No view row was applied twice, every order was confirmed exactly once, and `stop()` ended all three loops.

## Options

1. (SELECTED) Rebuild every processor in a supervised loop, reusing an in-memory view's policy
2. Keep ADR028's restart, closing only the upstream and processing the same policy again
3. Rebuild every processor in full, including in-memory views

### Option 1 (SELECTED): Rebuild every processor in a supervised loop, reusing an in-memory view's policy

The supervisor runs one loop per processor, and each processor runs exactly once in each process that ADR028 assigns it to. Each pass builds the processor, enters it with `with`, and blocks on `run_forever()`. Leaving the block calls `close()`, which releases the processor, its upstream application and its policy. After an error, the loop waits with backoff and builds again. A build differs by backend:

| Processor | Runs in | Each build constructs | Each build reuses |
| --- | --- | --- | --- |
| In-memory view or ledger | the API | a processor over a new upstream application from `processor_app()` | the policy and the view that the routes hold |
| Postgres view | the worker | a new policy, and a processor over a new upstream application | nothing |
| Automation | the worker | a new policy over a new application, and a processor over a new upstream application | nothing |

The supervisor counts consecutive failures while the processor's tracked position does not advance, whatever the error type, and resets the count when the position moves. Past the limit it gives up. The API then answers `/readyz` with 503. The worker stops its other processors and exits with status 1, so the orchestrator restarts it. On shutdown the supervisor sets a stop flag and calls `stop()` on each running processor. `run_forever()` then raises `CancelledByUserError`, which the loop treats as a clean exit.

Two rules come with the loop. A route that reads a Postgres view keeps a reference to the reader policy, not only its `read_model`, so that garbage collection does not close the policy's pool. An in-memory view validates an event before it mutates anything, because a rebuild replays the failed event into the same view, and a dictionary does not roll back the way a Postgres transaction does.

#### Consequences

- Adopted because: every processor restarts the same way, in the API and in the worker, and each build releases its resources through the library's own `close()`, as the library's author advised and the b5 docs show.
- Adopted because: the routes keep the same in-memory view, which resumes from its tracked position instead of replaying the whole log. In our tests the view stayed the same object and kept its rows.
- Adopted because: counting failures by progress catches errors of any type, including UmaDB's `CancelledByServerError`, and still stops on an event that fails every time.
- Adopted because: the worker retries a transient error in place, so a short UmaDB outage or an automation stopping under ADR030 no longer restarts every processor in the worker.
- Adopted despite: a build differs by backend, so each slice must follow the rule for which parts to construct and which to reuse.
- Adopted despite: a route that reads a Postgres view must hold the reader policy, not only `read_model`, or its pool closes when the policy is garbage-collected.
- Adopted despite: in-memory view methods must validate before they mutate. This rule rests on reasoning; our tests did not cover a partial mutation.
- Adopted despite: when the worker gives up on one processor, it stops all its other processors too.

### Option 2: Keep ADR028's restart, closing only the upstream and processing the same policy again

The prior state from ADR028. The API's supervisor closes a dead processor's upstream application and calls `policy.process()` again on the same policy with a new application, never `processor.close()`. The worker exits with status 1 on the first error.

#### Consequences

- Rejected because: a restart reuses a policy that the failed processor ran and never runs the library's `close()`, which the library's author advised against.
- Rejected because: the API and the worker restart differently, and the worker restarts its whole process, with every processor in it, for a transient error in one.
- Rejected despite: it is already in place and needs no change, and it never closes a policy, so no build has to be careful about what it reuses.

### Option 3: Rebuild every processor in full, including in-memory views

Every build constructs a new policy, view and processor, exactly as the b5 docs' loop does. Routes look up the current in-memory view through the supervisor instead of holding one.

#### Consequences

- Rejected because: each rebuild starts an in-memory view empty and replays the whole log, so routes read an incomplete view, and read-your-writes requests wait (ADR015) until it catches up.
- Rejected because: routes need an indirection to find the current view, because the view they hold can be replaced at any moment.
- Rejected despite: every processor would build the same way, matching the b5 docs' loop, with nothing reused across builds.

## Advice

- Don't restart a processor without re-instantiating all of it. Run it as a context manager so its resources are fully released, inside a try/except loop where transient operational errors cause a restart and errors that recur until a bug is fixed raise an alert. Stop it with `stop()`, not `run_forever(timeout=0)`, and run exactly one supervised instance of each processor. - John Bywater, author of the eventsourcing library, 2026-12-28

## Supporting Material

- eventsourcing 10.0.0b5 docs, *Subscriptions and event processing*: the worker loop that builds the upstream application, policy and processor in one `with` block and retries after `OperationalError` https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/docs/explanation/subscriptions_and_event_processing.md?plain=1#L131-L160
- eventsourcing 10.0.0b5 tutorial, part 5: running the policy and the processor as context managers so subscriptions and connections are closed cleanly https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/docs/tutorials/part5.md?plain=1#L85-L113
- eventsourcing 10.0.0b5 source: `ClosingContextManager`, whose `__exit__` and `__del__` call `close()` https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/common.py#L14-L44
- eventsourcing 10.0.0b5 source: `EventProcessor.stop()` https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/projection.py#L559-L561 and `run_forever()` raising `CancelledByUserError` once stopped https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/projection.py#L620-L633
- eventsourcing 10.0.0b5 source: `EventProcessor.close()` closing upstream and then the policy https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/projection.py#L670-L690
- eventsourcing 10.0.0b5 source: `ReadModelPolicy.close()` closing its infrastructure factory https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/projection.py#L190-L192 and `GenericDownstreamDcbPolicy.close()` closing its application https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/projection.py#L457-L459
- eventsourcing 10.0.0b5 source: the POPO infrastructure factories' `close()`, which does nothing https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/popo.py#L337-L339 and https://github.com/pyeventsourcing/eventsourcing/blob/cdad0f6b282dbcd7199c02a7b9f7800e5070c216/eventsourcing/popo.py#L521-L523
- psycopg_pool 3.3.4 source: a closed pool raises `PoolClosed` because it "cannot be reused" https://github.com/psycopg/psycopg/blob/c45ab2a76fcc58387f557c5e1903371439aef448/psycopg_pool/psycopg_pool/base.py#L133-L135
