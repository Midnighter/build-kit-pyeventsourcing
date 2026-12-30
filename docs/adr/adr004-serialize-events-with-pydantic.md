# ADR004 - Serialize events with Pydantic

- Date: 2026-08-03
- Status: ACCEPTED
- Author: Moritz E. Beber

## Decision

Every domain event in a generated project is a Pydantic model that subclasses `eventsourcing.pydantic.Decision`, and the project's application is the `DcbApplication` from `eventsourcing.pydantic`, whose transcoder writes and reads those models.

## Context

The build kit generates Python projects on pyeventsourcing's dynamic consistency boundary (DCB) API, targeting `eventsourcing ~=10.0.0a7`. Each bounded context keeps its domain events in one shared `events.py` module, and agents write a new event class there whenever a slice needs one. How those classes are declared decides how the event store serializes them.

pyeventsourcing 10.0.0a7 ships three event modules, each with its own `Decision` base class and transcoder: `eventsourcing.dataclasses` (Python data classes as JSON), `eventsourcing.msgspec` (`msgspec.Struct` as MessagePack) and `eventsourcing.pydantic` (Pydantic models). A project picks one by importing its `Decision`, `Slice`, `Selector` and `DcbApplication` from that module.

The generated projects serve their slices over HTTP with FastAPI, which validates request and response bodies as Pydantic models (ADR005). Pydantic is therefore a dependency of every project already.

## Options

1. (SELECTED) Pydantic events with the `eventsourcing.pydantic` transcoder
2. Data class events with the `eventsourcing.dataclasses` JSON transcoder
3. msgspec events with the `eventsourcing.msgspec` MessagePack transcoder

### Option 1 (SELECTED): Pydantic events with the `eventsourcing.pydantic` transcoder

Events subclass `eventsourcing.pydantic.Decision` and declare typed fields. The root `pyproject.toml` installs `eventsourcing[pydantic,postgres,umadb]`, and every skill template imports `Decision`, `Slice`, `Selector` and `DcbApplication` from `eventsourcing.pydantic`.

#### Consequences

- Adopted because: FastAPI already uses Pydantic heavily, so events and HTTP bodies are written with one modelling library, and the project adds no serialization library of its own.
- Adopted because: since version 2, Pydantic's core is written in Rust, so serialization is fast.
- Adopted despite: with its default configuration, Pydantic validates every input, which is redundant for events that already hold validated domain data.
- Adopted despite: adopters of the build kit who do not know Pydantic may have to learn it, although it is widely used.

### Option 2: Data class events with the `eventsourcing.dataclasses` JSON transcoder

Events are Python data classes, encoded as JSON by a transcoder built on the standard library's `json` module.

#### Consequences

- Rejected because: the project would model events with data classes and HTTP bodies with Pydantic, two libraries for the same job.
- Rejected because: the library itself calls its handling of custom types limited and points to Pydantic or msgspec for anything more.
- Rejected despite: it needs no extra dependency.

### Option 3: msgspec events with the `eventsourcing.msgspec` MessagePack transcoder

Events are `msgspec.Struct` classes, encoded as MessagePack by the `msgspec` package, installed through the library's `msgspec` extra.

#### Consequences

- Rejected because: it adds a second modelling library next to the Pydantic that FastAPI already brings.
- Rejected despite: MessagePack is fast and compact.

## Supporting Material

- Initial build kit with Pydantic events and the `pydantic` extra https://github.com/Midnighter/build-kit-pyeventsourcing/commit/7b90a21463d760df17b224bb7196a9e1371d6d39
- pyeventsourcing README listing the Pydantic, msgspec and data class modules, at v10.0.0a7 https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0a7/README.md
- DCB documentation on choosing a transcoder, at v10.0.0a7 https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0a7/docs/topics/dcb.rst
- The `eventsourcing.pydantic` transcoder at v10.0.0a7 https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0a7/eventsourcing/pydantic/transcoder.py
- The `eventsourcing.dataclasses` transcoder at v10.0.0a7 https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0a7/eventsourcing/dataclasses/transcoder.py
- The `eventsourcing.msgspec` transcoder at v10.0.0a7 https://github.com/pyeventsourcing/eventsourcing/blob/v10.0.0a7/eventsourcing/msgspec/transcoder.py
