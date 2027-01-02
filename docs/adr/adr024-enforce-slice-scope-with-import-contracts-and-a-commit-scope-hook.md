# ADR024 - Enforce slice scope with import contracts and a commit-scope hook

- Date: 2026-12-31
- Status: ACCEPTED
- Amended by [ADR033 - Organize a generated package into contexts and shared modules](adr033-organize-a-generated-package-into-contexts-and-shared-modules.md), 2027-01-02: Moves contexts under a `context` package and horizontal code behind a `shared` package, and replaces the import contracts with seven that also keep bounded contexts apart and stop shared code and `health` from importing slices.
- Author: Moritz E. Beber

## Decision

A generated project enforces slice scope from two sides, both as local pre-commit hooks. An import-linter independence contract keeps each slice's code independent of every other slice. A commit-scope guard, ported from the eventmodelers.ai Node build kit, rejects every slice commit that changes files outside its own slice. Slices live in a `slice` sub-package of their context, `src/{package}/{context}/slice/{slice}/`, so that one contract names them all. Neither hook goes through `core.hooksPath`.

## Context

The kit builds one board slice per commit (ADR001). Slices share only their context's `events.py`, `main.py` and the shared runtime, which is committed on its own as a `chore:` (ADR010). Prompt rules tell the agent what a slice may touch, but a rule the agent can ignore does not keep a slice in scope.

Slice scope has two sides. The first is what a slice's code imports: a slice that imports another slice's command or projection is no longer self-contained, whatever the commit holds. The second is which files a slice commit changes: a slice commit that also changes `pyproject.toml`, a lock file or a shared runtime module breaks the one-slice-per-commit unit that the run loop builds, checks and reports on. Neither check sees the other side.

course-subscriptions-app enforces the import side with import-linter, run as `hatch run architecture:check` in its pre-commit hooks. Its slices sit in a `slice` sub-package of their context, so a single independence contract over `course_subscriptions.*.slice.*` covers every slice, present and future.

The eventmodelers.ai CLI, `@eventmodelers/cli` 2.1.7, enforces the commit side for its Node stack. A runner, `.build-kit/lib/check-commit-scope.cjs`, loads numbered check modules from `lib/checks/` and runs them on the staged files of any commit that touches a slice. Four of its eight checks belong to the Node stack alone: append-only SQL migrations, no invented fields in TypeScript, OpenAPI annotations, and `tsc`. Upstream installs the guard with `init --hooks`, which copies `.githooks/pre-commit` into the project and sets `git config core.hooksPath .githooks`.

This kit's projects run all their checks through the pre-commit framework: ruff, pyrefly, the test suites and the OpenAPI regeneration. The framework's hook lives in `.git/hooks/pre-commit`, and git ignores that directory once `core.hooksPath` points elsewhere.

## Options

1. (SELECTED) An import-linter independence contract and the ported commit-scope guard, both as local pre-commit hooks
2. Install the commit-scope guard the upstream way, with `init --hooks` and `core.hooksPath`
3. Keep slice scope to the prompt's rules and the existing hooks

### Option 1 (SELECTED): An import-linter independence contract and the ported commit-scope guard, both as local pre-commit hooks

Every slice lives in the `slice` sub-package of its context. The template's `pyproject.toml` configures import-linter with the independence contract from course-subscriptions-app: the modules under `{package}.*.slice.*` must not import one another. A hatch environment `architecture` runs `lint-imports`, and the pre-commit hook `hatch-architecture-check` calls it.

The kit ports the upstream commit-scope runner and the four checks that apply to Python:

- blocked paths: `pyproject.toml`, `requirements*` and the shared runtime modules;
- slice scope: every staged file belongs to one slice, its tests, or a shared file the build skills tell a slice to edit;
- an acceptance test for every changed slice under `tests/acceptance/`;
- at least as many test functions as `slice.json` has specifications.

The slice-scope allow-list holds `main.py`, `tests/integration/conftest.py`, `docs/openapi.json`, `.build-kit/AGENTS.md` and all of `.build-kit/.slices/`. A slice may create `projection.py`, `health.py` and `view.py` when they are absent, and may edit `auth.py` but not create it. Each ported file names its source, `@eventmodelers/cli 2.1.7, stacks/node`, and marks every change for this kit with `pyeventsourcing:`. The guard runs as the local hook `build-kit-commit-scope`, first in `.pre-commit-config.yaml`, and skips itself when the runner is missing, so commits keep working after `uninstall`. `CLAUDE.md` states what both hooks enforce and that shared runtime goes first, as a `chore:`.

#### Consequences

- Adopted because: both sides of slice scope fail at commit time. A slice that imports another slice fails the independence contract, and a slice commit that touches the manifest, the lock files or the shared runtime fails the guard.
- Adopted because: the `slice` sub-package lets one wildcard contract cover every slice the run loop adds, with no contract to update per slice.
- Adopted because: every existing check keeps running. Both checks are hooks in the same `.pre-commit-config.yaml`, and `core.hooksPath` stays untouched.
- Adopted because: the ported guard stays close to upstream and marks each change, so a later upstream version can be compared file by file.
- Adopted despite: the allow-list is wider than one slice. All of `.build-kit/.slices/` passes, because the run loop rewrites `slice.json` and `index.json` when it claims a slice.
- Adopted despite: the guard is JavaScript and needs Node in a Python project. The kit already needs Node for the eventmodelers.ai CLI.
- Adopted despite: the spec check is a heuristic. It counts test functions and does not match them to specifications. Invented fields remain the job of the build skills' verification against `slice.json`.
- Adopted despite: the `slice` sub-package adds one level to every slice's import path.

### Option 2: Install the commit-scope guard the upstream way, with `init --hooks` and `core.hooksPath`

Ship a `templates/root/.githooks/pre-commit` like the Node stack's, and let `init --hooks` set `core.hooksPath .githooks`.

#### Consequences

- Rejected because: setting `core.hooksPath` stops git from calling the pre-commit framework's hook, so ruff, pyrefly, the import contract, the test suites and the OpenAPI regeneration silently stop running.
- Rejected despite: it is the upstream mechanism and needs no change to the CLI.

### Option 3: Keep slice scope to the prompt's rules and the existing hooks

The build skills and `CLAUDE.md` tell the agent what a slice may touch and import, and the existing hooks check style, types and tests.

#### Consequences

- Rejected because: nothing enforces the rules, so a slice that imports another slice, or a commit that mixes a slice with shared changes, goes through.
- Rejected despite: it needs no new code, and the existing hooks already catch much of what the Node-specific checks catch.

## Supporting Material

- The import-linter independence contract in course-subscriptions-app https://github.com/Midnighter/course-subscriptions-app/blob/f9e48e7/pyproject.toml#L131-L140
- The `hatch-architecture-check` hook in course-subscriptions-app https://github.com/Midnighter/course-subscriptions-app/blob/f9e48e7/.pre-commit-config.yaml
- The commit-scope guard as ported https://github.com/Midnighter/build-kit-pyeventsourcing/tree/63f5496/templates/build-kit/lib
- The `build-kit-commit-scope` hook https://github.com/Midnighter/build-kit-pyeventsourcing/blob/63f5496/templates/root/.pre-commit-config.yaml
- The upstream runner and checks, `@eventmodelers/cli` v2.1.7 https://github.com/Nebulit-GmbH/Eventmodelers-Build-Kits/tree/v2.1.7/eventmodelers-cli/stacks/node/templates/build-kit/lib
- The upstream `.githooks/pre-commit` https://github.com/Nebulit-GmbH/Eventmodelers-Build-Kits/blob/v2.1.7/eventmodelers-cli/stacks/node/templates/root/.githooks/pre-commit
- How upstream `init --hooks` sets `core.hooksPath` https://github.com/Nebulit-GmbH/Eventmodelers-Build-Kits/blob/v2.1.7/eventmodelers-cli/cli.js#L1666-L1727
- import-linter contract types, v2.13, the version course-subscriptions-app pins https://github.com/import-linter/import-linter/tree/v2.13/docs/contract_types
