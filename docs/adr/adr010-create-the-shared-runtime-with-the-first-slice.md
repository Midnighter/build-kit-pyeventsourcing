# ADR010 - Create the shared runtime with the first slice

- Date: 2026-08-11
- Status: ACCEPTED
- Author: Moritz E. Beber

## Decision

A generated project's shared runtime is created by the first build skill that runs in it, before that skill builds its slice. The code lives inside the kit's instructions: *First-time project setup* in `CLAUDE.md`, with longer modules in `.build-kit/references/`. Every build skill's Step 0 re-checks the list and creates whatever is missing. The shared runtime is the package skeleton, `application.py`, `main.py` and the shared test fixture, plus the values filled in for the `TODO` placeholders in `pyproject.toml`.

## Context

`init` copies `templates/root` into the new project file for file. The kit's own installer (7b90a21) used a plain `cpSync`, with no placeholder substitution and no hook that runs afterwards. The eventmodelers CLI that replaced it (83043bc) installs the same directory. So the template cannot know the package name. `pyproject.toml` ships with `TODO` in about a dozen places (`name`, `packages = ["src/TODO"]`, `--cov=TODO`, ...), and `src/` ships empty. Every shared module imports from the project's own package (`from snake_case({ProjectName}).application import ...`), so none of them can ship ready-made.

The build skills nevertheless assumed these modules existed. The state-change skill called `main.py` "EDITED, not created" and said `application.py` is "never edited", but no instruction created either one. Only `telemetry.py` and `projection.py` carried a rule, "create ONLY if absent, never per-slice". The first slice in a new project therefore had to improvise the runtime alongside its own code.

The first build is also the first moment an agent works in the project with the project's name available. That makes it the earliest point at which the placeholders can be resolved and the modules written.

## Options

1. (SELECTED) Create the shared runtime with the first slice, from code embedded in the kit's instructions
2. Render the shared runtime from a copier template

### Option 1 (SELECTED): Create the shared runtime with the first slice

Before the first build skill builds its slice, it checks for the shared-runtime files and creates any that are missing, in a fixed order. It resolves the `TODO` placeholders first, then writes the modules from code given verbatim in `CLAUDE.md` or a reference file, and commits them on their own as a `chore:` before starting the slice (6a28688). Each skill's Step 0 repeats the check, so a project set up incompletely is repaired at the next slice instead of carrying the gap forward. Modules that only some boards need are created by the first slice that uses them: `projection.py` (6a28688), and `health.py` and `auth.py` (884d9eb), because each is "dead code until the board asks for it".

#### Consequences

- Adopted because: it needs nothing from the installer; it works with the verbatim copy the CLI does.
- Adopted because: the project name is known by then, so the placeholders and imports can be filled in.
- Adopted because: Step 0 makes setup repeatable: a half-set-up project heals at the next slice.
- Adopted because: optional modules can wait for the slice that needs them, so a board without projections never gets projection code.
- Adopted despite: a deterministic template would be enough. Filling in a package name and writing fixed modules needs no generative AI in principle, yet an agent does it.

### Option 2: Render the shared runtime from a copier template

Keep the shared runtime as a copier template that takes the project name and renders `pyproject.toml` and the shared modules with every placeholder filled in.

#### Consequences

- Rejected because: it was unclear when and how to instantiate the template. `init` only copies files, and nothing in the install runs a template afterwards.
- Rejected despite: the output would be deterministic, the same files for the same project name, without an agent in the loop.

## Supporting Material

- *First-time project setup* as first added https://github.com/Midnighter/build-kit-pyeventsourcing/blob/c5b5a74/templates/root/CLAUDE.md
- Step 0 and the shared-runtime table https://github.com/Midnighter/build-kit-pyeventsourcing/blob/6a28688/templates/root/CLAUDE.md
- The kit's original installer, which copied `templates/root` verbatim https://github.com/Midnighter/build-kit-pyeventsourcing/blob/7b90a21/src/cli.js
- copier v9.17.1, the release current at the time of the decision https://github.com/copier-org/copier/blob/v9.17.1/README.md
