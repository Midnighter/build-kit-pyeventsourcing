# ADR001 - Build each board slice as a vertical slice with a skill

- Date: 2026-08-03
- Status: ACCEPTED
- Author: Moritz E. Beber

## Decision

Each slice on the eventmodelers.ai board becomes one self-contained slice in the code, under `src/{project}/{context}/{slice}/`, with its own tests. One of three skills builds it, chosen by the slice type: `build-state-change`, `build-state-view` or `build-automation`. Slices share only their context's `events.py` and the project's shared runtime.

## Context

The kit drives an autonomous build loop from an eventmodelers.ai board. The board models a system as slices and exports each one as a `slice.json`. The kit treats that file as the source of truth for fields, events and specifications. The board has four slice types: state change, state view, automation, and translation of an external event. The loop claims one "Planned" slice per iteration, builds it, runs its checks, commits, and reports the outcome back to the board. The kit started from the eventmodelers.ai Node build kit. That kit already routed each slice type to a skill and told the agent not to implement slices by hand.

## Options

1. (SELECTED) One vertical slice per board slice, built by a skill per slice type

No alternative was considered. Vertical slices are the consensus in the event modeling community, and every other build kit this one was adapted from works this way.

### Option 1 (SELECTED): One vertical slice per board slice, built by a skill per slice type

A slice folder holds the slice's command or read model, its route or projection, and its acceptance and integration tests. Adding a slice touches only its own folder, its tests, and one router line in `main.py`.

#### Consequences

- Adopted because: vertical slices are the event modeling community's consensus and the standard practice of the build kits this one was adapted from, so the kit fits the board and the Node kit's loop without translation.
- Adopted because: the code's unit of work matches the board's, so the loop can build, check, commit and report one slice at a time, and a later check can reject a slice commit that reaches outside its slice.
- Adopted because: a skill per slice type makes builds repeatable and lets `slice.json` be checked field by field against the code.
- Adopted despite: whatever slices share, such as the shared runtime, the context's events and the router list, needs rules of its own. That is why every skill re-checks the runtime in its Step 0, and why route order is "an accident of build order".
- Adopted despite: logic that spans slices, such as views advertising which commands are currently legal, would cut across the slice boundary (`notes.md`, deferred `availableIntentions`).

## Supporting Material

- eventmodelers.ai documentation on agentic building, archived 2026-12-29: https://web.archive.org/web/20261229212459/https://app.eventmodelers.ai/documentation/agentic-building
