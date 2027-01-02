# Supervisor reference implementation

The working source for `src/snake_case({ProjectName})/shared/supervisor.py`, its wiring, and its
tests. Copy from here rather than deriving it from prose — the *why* lives in
`.build-kit/CLAUDE.md` → *Projection runners* and *Supervising projections* and is
deliberately not repeated below.

Read this when:

- **First-time project setup** creates the shared runtime (`.build-kit/CLAUDE.md` →
  *First-time project setup*), or
- a build skill's **Step 0** finds `supervisor.py` missing in an existing project.

`supervisor.py` is shared runtime, written **once** per project. If it already exists,
import its names from `snake_case({ProjectName}).shared` and change nothing.

### Placeholders

Every placeholder used below, so you do not have to open a build skill to resolve one.
All are **PascalCase**; the `snake_case(...)` form is derived from them at
code-generation time, never carried separately.

| Placeholder | Derived from | Example |
|---|---|---|
| `{ProjectName}` | `[project] name` in `pyproject.toml`, PascalCase | `MyProject` |
| `snake_case({ProjectName})` | the single top-level package under `src/` — **confirm it on disk** rather than deriving a name that is not there | `my_project` |
| `{ProjectAuthor}` | `name` from `[project] authors` — copy the exact spelling already used by existing modules | `A. N. Author` |
| `{YYYY}` | the current year, matching the headers on existing modules | `2026` |

The Example column is a worked illustration only — every value comes from the project you
are in, never from this table.

Every file below still needs the copyright header and docstrings the pre-commit hooks
enforce — they are present in these templates, unlike the abbreviated ones in the build
skills.

---

## 1. `src/snake_case({ProjectName})/shared/supervisor.py`

```python
# Copyright {YYYY} {ProjectAuthor}
"""Run the event processors of one process under supervision."""

import contextlib
import logging
import math
import threading
from typing import TYPE_CHECKING, Any

from eventsourcing.common import ClosingContextManager
from eventsourcing.popo import POPODcbRecorder, POPOTrackingRecorder
from eventsourcing.projection import GenericDownstreamDcbPolicy

from snake_case({ProjectName}).shared.application import {ProjectName}App
from snake_case({ProjectName}).shared.telemetry import instrument_recorder

if TYPE_CHECKING:
    from collections.abc import Callable

    from eventsourcing import ReadModelPolicy
    from eventsourcing.persistence.common import AbstractTrackingRecorder
    from eventsourcing.projection import EventProcessor
    from eventsourcing.pydantic import DownstreamDcbPolicy

MAX_FAILURES = 10
_FIRST_DELAY = 0.1

logger = logging.getLogger(__name__)


def processor_app(app: {ProjectName}App) -> {ProjectName}App:
    """Return an application that a processor may own and close."""
    if isinstance(app.recorder, POPODcbRecorder):
        return app  # The only in-memory store, and closing it does nothing.
    dedicated = {ProjectName}App()
    instrument_recorder(dedicated)
    return dedicated


def _tracked_position(processor: EventProcessor[Any, Any]) -> int | None:
    """Return the position of the last event the processor tracked."""
    recorder = processor.downstream
    if isinstance(recorder, GenericDownstreamDcbPolicy):
        recorder = recorder.app.recorder
    return recorder.max_tracked_position(processor.name)


def supervise(
    name: str,
    build: Callable[[], EventProcessor[Any, Any]],
    stopping: threading.Event,
    *,
    max_failures: int = MAX_FAILURES,
) -> bool:
    """Run a processor, rebuilding it after errors; return True on giving up."""
    failures = 0
    position: int | None = None  # The last tracked position seen.
    while not stopping.is_set():
        try:
            with build() as processor:
                if stopping.is_set():  # `stop()` may have missed this one.
                    processor.stop()
                try:
                    if failures:
                        # Forget them as soon as the processor makes progress.
                        processor.wait_for(
                            0 if position is None else position + 1,
                            timeout=math.inf,
                        )
                        failures = 0
                    processor.run_forever()
                finally:
                    # Read before `with` closes the recorder, if it answers.
                    with contextlib.suppress(Exception):
                        if (tracked := _tracked_position(processor)) != position:
                            position, failures = tracked, 0
        except Exception:
            if stopping.is_set():  # `stop()` makes `run_forever()` raise.
                break
            failures += 1
            logger.exception(
                "Processor %s failed (%d of %d)",
                name,
                failures,
                max_failures,
            )
            if failures >= max_failures:
                return True
            stopping.wait(_FIRST_DELAY * 2 ** (failures - 1))
    return False


class Processors(ClosingContextManager):
    """The event processors of one process, each on a supervising thread."""

    def __init__(self, app: {ProjectName}App, *, worker: bool = False) -> None:
        self.view_stores: dict[str, AbstractTrackingRecorder] = {}
        self.ended = threading.Event()  # Set when a supervising thread ends.
        self._app = app
        self._worker = worker
        # Over an in-memory event store, the API runs every processor.
        self._in_memory_store = isinstance(app.recorder, POPODcbRecorder)
        self._policies: list[ReadModelPolicy[Any, Any]] = []
        self._threads: list[threading.Thread] = []
        self._running: dict[str, EventProcessor[Any, Any]] = {}
        self._gave_up: set[str] = set()
        self._ended: set[str] = set()
        self._stopping = threading.Event()

    def add_view[TView: AbstractTrackingRecorder](
        self,
        name: str,
        create_policy: Callable[[], ReadModelPolicy[Any, TView]],
    ) -> TView:
        """Register a materialized view and return what its routes read."""
        policy = create_policy()
        self._policies.append(policy)  # A dropped policy closes its pool.
        view = policy.read_model
        self.view_stores[name] = view
        if isinstance(view, POPOTrackingRecorder):
            if not self._worker:
                self.start(name, lambda: policy.process(processor_app(self._app)))
        elif self._worker or self._in_memory_store:
            self.start(
                name,
                lambda: create_policy().process(processor_app(self._app)),
            )
        return view

    def add_automation(
        self,
        name: str,
        create_policy: Callable[[{ProjectName}App], DownstreamDcbPolicy[Any]],
    ) -> None:
        """Register an automation."""
        if self._worker or self._in_memory_store:
            self.start(
                name,
                lambda: create_policy(processor_app(self._app)).process(
                    processor_app(self._app),
                    processor_name=name,
                ),
            )

    def start(
        self,
        name: str,
        build: Callable[[], EventProcessor[Any, Any]],
        *,
        max_failures: int = MAX_FAILURES,
    ) -> None:
        """Supervise what `build` returns on a thread of its own."""

        def build_and_keep() -> EventProcessor[Any, Any]:
            processor = self._running[name] = build()
            return processor

        def run() -> None:
            try:
                if supervise(
                    name,
                    build_and_keep,
                    self._stopping,
                    max_failures=max_failures,
                ):
                    self._gave_up.add(name)
            finally:
                self._ended.add(name)
                self.ended.set()

        thread = threading.Thread(target=run, name=name, daemon=True)
        thread.start()
        self._threads.append(thread)

    def gave_up(self) -> list[str]:
        """Return the processors that failed too often to keep rebuilding."""
        return sorted(self._gave_up)

    def died(self) -> list[str]:
        """Return those whose thread ended without giving up or being stopped."""
        if self._stopping.is_set():
            return []
        return sorted(self._ended - self._gave_up)

    def close(self) -> None:
        """Stop every processor, then close the policies that routes read."""
        self._stopping.set()
        for processor in list(self._running.values()):
            processor.stop()
        for thread in self._threads:
            thread.join()
        for policy in self._policies:
            policy.close()
```

---

## 2. Wiring — written once

`shared/__init__.py` re-exports the module's public names, and the `main.py` lifespan and
`worker.py` each open a `Processors` registry. Both entrypoints are written out in
`.build-kit/CLAUDE.md` → *First-time project setup*, because slices edit them: a slice
with a processor adds its registration to both, as *Projection runners* shows.

---

## 3. `tests/unit/test_supervisor.py`

Real tests of `supervise()`, over an in-memory store and a view that can be told to stop
answering, as a store does during an outage.

```python
# Copyright {YYYY} {ProjectAuthor}
"""Unit tests for `supervise()`."""

import queue
import threading
from concurrent.futures import Future, ThreadPoolExecutor
from typing import TYPE_CHECKING, Any, override

import pytest
from eventsourcing import ReadModelPolicy, Tagged, TrackingInfo
from eventsourcing.popo import POPOTrackingRecorder
from eventsourcing.pydantic import Decision
from eventsourcing.utils import get_topic

from snake_case({ProjectName}).shared import {ProjectName}App, supervise

if TYPE_CHECKING:
    from collections.abc import Iterator

    from eventsourcing.projection import EventProcessor


class _Probed(Decision):
    """An event only these tests record."""

    number: int
    outage: bool = False


class _View(POPOTrackingRecorder):
    """A view whose tracked position cannot be read while it is unreachable."""

    unreachable = False

    @override
    def max_tracked_position(self, context_name: str) -> int | None:
        if self.unreachable:
            raise ConnectionError
        return super().max_tracked_position(context_name)


class _Policy(ReadModelPolicy[Tagged[Decision], _View]):
    """Fail each event as many times as `failing` says, then track it."""

    topics = (get_topic(_Probed),)
    failing: dict[int, int]
    processed: queue.Queue[int]

    @override
    def process_event(
        self,
        envelope: Tagged[Decision],
        tracking: TrackingInfo,
    ) -> None:
        decision = envelope.decision
        assert isinstance(decision, _Probed)
        if self.failing.get(decision.number, 0):
            self.failing[decision.number] -= 1
            self.read_model.unreachable = decision.outage
            msg = f"event {decision.number}"
            raise ConnectionError(msg)
        self.read_model.insert_tracking_info(tracking)
        self.processed.put(decision.number)


class _Supervised:
    """One processor under `supervise()`, on a thread of its own."""

    def __init__(self, app: {ProjectName}App) -> None:
        self.app = app
        self.policy = _Policy.construct(_View)
        self.policy.failing = {}
        self.policy.processed = queue.Queue()
        self.builds = 0
        self.processor: EventProcessor[Any, Any] | None = None
        self.stopping = threading.Event()
        self.pool = ThreadPoolExecutor(max_workers=1)

    def build(self) -> EventProcessor[Any, Any]:
        """Build the processor again, with its view reachable."""
        self.builds += 1
        self.policy.read_model.unreachable = False
        self.processor = self.policy.process(self.app)
        return self.processor

    def run(self, max_failures: int = 10) -> Future[bool]:
        """Start supervising."""
        return self.pool.submit(
            supervise,
            "probe",
            self.build,
            self.stopping,
            max_failures=max_failures,
        )

    def record(self, number: int, *, outage: bool = False) -> None:
        """Record an event for the processor."""
        decision = _Probed(number=number, outage=outage)
        self.app.events.append([Tagged(decision=decision, tags=["probe:1"])])

    def processed(self) -> int:
        """Return the number of the next event processed."""
        return self.policy.processed.get(timeout=5)

    def stop(self) -> None:
        """Shut down as `Processors` does."""
        self.stopping.set()
        if self.processor is not None:
            self.processor.stop()
        self.pool.shutdown()


@pytest.fixture
def supervised() -> Iterator[_Supervised]:
    """Provide a processor to supervise, and stop it afterwards."""
    with {ProjectName}App() as app:
        probe = _Supervised(app)
        yield probe
        probe.stop()


def test_supervise_rebuilds_after_an_error(supervised: _Supervised) -> None:
    """The event that failed is delivered to a new processor."""
    supervised.policy.failing = {1: 1}
    supervised.record(1)

    supervised.run()

    assert supervised.processed() == 1
    assert supervised.builds == 2


def test_supervise_resets_the_count_when_the_position_advances(
    supervised: _Supervised,
) -> None:
    """Three failures do not reach a limit of two when events get through."""
    supervised.policy.failing = {1: 1, 2: 1, 3: 1}
    for number in (1, 2, 3):
        supervised.record(number)

    run = supervised.run(max_failures=2)

    assert [supervised.processed() for _ in range(3)] == [1, 2, 3]
    assert supervised.builds == 4
    assert not run.done()


def test_supervise_does_not_add_one_outage_to_the_next(
    supervised: _Supervised,
) -> None:
    """Progress clears the count even if the position was unreadable before."""
    supervised.policy.failing = {1: 1, 2: 1}
    run = supervised.run(max_failures=2)
    supervised.record(1, outage=True)
    assert supervised.processed() == 1
    supervised.stopping.wait(1)  # Time for the supervisor to see the progress.

    supervised.record(2, outage=True)

    assert supervised.processed() == 2
    assert not run.done()


def test_supervise_gives_up_without_progress(supervised: _Supervised) -> None:
    """An event that always fails ends supervision at the limit."""
    supervised.policy.failing = {2: 100}
    supervised.record(1)
    supervised.record(2)

    run = supervised.run(max_failures=3)

    assert run.result(timeout=5) is True
    assert supervised.builds == 3


def test_supervise_exits_cleanly_on_stop(supervised: _Supervised) -> None:
    """One processor keeps running until stopped, which is not a failure."""
    run = supervised.run()
    supervised.record(1)
    assert supervised.processed() == 1
    supervised.stopping.wait(0.5)  # Time to stop on its own, if it would.

    supervised.stop()

    assert run.result(timeout=5) is False
    assert supervised.builds == 1
```

---

## 4. `tests/unit/test_worker.py`

The worker refuses an in-memory event store, which is what an unconfigured environment
selects.

```python
# Copyright {YYYY} {ProjectAuthor}
"""Unit tests for the worker entrypoint."""

import pytest

from snake_case({ProjectName}).worker import main


def test_worker_refuses_an_in_memory_event_store() -> None:
    """The API runs every processor over such a store, so the worker exits."""
    with pytest.raises(SystemExit, match="in memory"):
        main()
```

---

## 5. Dependencies

Nothing to add: the project template already declares `eventsourcing` and `pytest`.
