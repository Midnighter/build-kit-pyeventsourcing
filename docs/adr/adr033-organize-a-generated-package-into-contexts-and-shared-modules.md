# ADR033 - Organize a generated package into contexts and shared modules

- Date: 2027-01-02
- Status: ACCEPTED
- Amends [ADR024 - Enforce slice scope with import contracts and a commit-scope hook](adr024-enforce-slice-scope-with-import-contracts-and-a-commit-scope-hook.md)
- Author: Moritz E. Beber

## Decision

A generated package has three parts. Bounded contexts live under `src/{package}/context/{context}/`, each with its `events.py` and its slices under `slice/{slice}/`. Horizontal code lives in `src/{package}/shared/`, which code outside it imports only through `{package}.shared`. The entrypoints `main.py`, `worker.py` and `health.py` stay in the package root. Seven import-linter contracts enforce the layout: slices may import shared code, nothing is imported between slices or between bounded contexts, and only `main` and `worker` import slices.

## Context

ADR024 put slices in `src/{package}/{context}/slice/{slice}/` and kept them apart with one independence contract over `{package}.*.slice.*`. The slice is the vertical unit (ADR001), and slices must stay independent of each other. A project also has horizontal code that every slice may use: API models, commands, metadata, OpenTelemetry, the application, views, the supervisor, and later authentication, authorization and idempotency. ADR024's layout left that code as modules in the package root, next to the contexts and the entrypoints, so no contract could tell shared code from a context.

Our tests, with import-linter 2.18 against a package shaped like a generated project and one violation at a time, showed what the contracts as ported from ADR024 miss. Shared code could import a slice unless that formed a cycle, `health` or a non-slice module in a context could import a slice, and one bounded context could import another. The `protected` contract on `health`, `main` and `worker` caught nothing the independence contract did not, and it fails with "not present in the graph" when `health.py` is missing, which forces every project to create `health.py` at setup. A contract that names a module literally fails when the module does not exist, while a wildcard that matches nothing passes.

The horizontal code needs a shape that lets slices import it, lets a contract check that they do so, and lets shared modules use each other freely without cycles.

## Options

1. (SELECTED) Contexts under a `context` package and horizontal code behind a `shared` package
2. Keep contexts directly under the package, as in ADR024
3. Horizontal modules flat in the package root
4. Underscore-named private modules in `shared/`

### Option 1 (SELECTED): Contexts under a `context` package and horizontal code behind a `shared` package

The package holds three kinds of module:

| Path | Holds |
| --- | --- |
| `src/{package}/main.py`, `worker.py`, `health.py` | the entrypoints; only `main` and `worker` import slices |
| `src/{package}/context/{context}/events.py` | a bounded context's events |
| `src/{package}/context/{context}/slice/{slice}/` | one vertical slice |
| `src/{package}/shared/` | `api`, `command`, `metadata`, `telemetry`, `application`, `view`, `supervisor`, and later `auth` and `idempotency` |

The package name `context` is singular on purpose. `shared/__init__.py` re-exports every public name of its modules with a redundant alias, such as `from {package}.shared.application import App as App`, and code outside `shared/` imports only from `{package}.shared`. Shared modules import each other by module path, in any direction, as long as the imports form no cycle. The template's ruff per-file ignores for `__init__.py` drop `F401`, so ruff reports a re-export without its alias, and any unused import, in an `__init__.py`.

The template's `pyproject.toml` holds seven contracts, with `TODO` as the package placeholder:

```toml
[[tool.importlinter.contracts]]
name = "Bounded contexts must be independent."
type = "independence"
modules = ["TODO.context.*"]

[[tool.importlinter.contracts]]
name = "Vertical slices must be strictly independent."
type = "independence"
modules = ["TODO.context.*.slice.*"]

[[tool.importlinter.contracts]]
name = "Only the entrypoints wire slices together."
type = "protected"
protected_modules = ["TODO.context.*.slice"]
allowed_importers = ["TODO.main", "TODO.worker"]

[[tool.importlinter.contracts]]
name = "Entrypoints, contexts and shared code form layers."
type = "layers"
containers = ["TODO"]
exhaustive = true
layers = ["main | worker", "(health)", "context", "shared"]
# hatch-vcs writes `_version.py` into the package when the project is installed.
exhaustive_ignores = ["_version"]

[[tool.importlinter.contracts]]
name = "Everything outside shared imports it through the package."
type = "protected"
protected_modules = ["TODO.shared.*"]
allowed_importers = ["TODO.shared"]

[[tool.importlinter.contracts]]
name = "Shared modules import their siblings, never the shared package."
type = "forbidden"
source_modules = ["TODO.shared.*"]
forbidden_modules = ["TODO.shared"]
as_packages = false
allow_indirect_imports = true

[[tool.importlinter.contracts]]
name = "Sibling modules must not import each other in a cycle."
type = "acyclic_siblings"
ancestors = ["TODO"]
```

In our tests these contracts caught:

- a slice importing another slice, in its own context or in another;
- any import of another context's `events`;
- shared code, `health` or a non-slice module in a context importing a slice;
- a slice importing `main` or `health`;
- an unlisted module in the package root;
- code outside `shared/` importing `{package}.shared.view` instead of `{package}.shared`;
- a shared module importing `{package}.shared`.

They passed a clean project, a project with a context added and no configuration changed, and a fresh project with only `main.py`, `worker.py` and no contexts. The layers contract ignores `_version`, the module hatch-vcs writes into the package root on install, which an exhaustive contract would otherwise reject in every installed project.

The `forbidden` contract guards against a runtime failure that no other contract sees. A shared module that runs `from {package}.shared import X` while `shared/__init__.py` is still executing failed with a circular `ImportError` when `X` was bound later in `__init__.py`, and worked silently when it was bound earlier. `acyclic_siblings` checks 10 generations below its ancestors by default, so it also catches a cycle between shared modules, which would fail at runtime too. We do not fix an order among the shared modules with a second layers contract: acyclicity keeps them importable, and a fixed order would need upkeep whenever a module moves.

With ruff 0.17.8 and the template's `select = ["ALL"]`, `from x import y as y` in an `__init__.py` passes without the `F401` ignore, with neither `F401` nor `PLC0414`, and a plain re-export is reported as `F401` with the fix "Use an explicit re-export". Pyrefly 1.5.3 reports no errors for code that imports through the re-exports.

#### Consequences

- Adopted because: slices import horizontal code and nothing else outside their own slice and their context's events, and a contract checks every import in both directions.
- Adopted because: no bounded context imports another, which the contracts as ported from ADR024 allowed.
- Adopted because: every contract uses wildcards or modules that always exist, so a new context or slice needs no change to `pyproject.toml`, and a fresh project passes before its first context exists.
- Adopted because: slices depend on the names `{package}.shared` exports, not on which shared module holds them, so shared modules can be split or merged without touching slices.
- Adopted because: the commit-scope guard can block all shared code with one pattern, `src/{package}/shared/`, instead of listing shared modules by name. Its current list names five modules and misses `view.py`.
- Adopted because: `health.py` can again be created by the first slice that needs it, because no contract names it literally. `worker.py` must still exist at setup, because compose runs it and a contract names it.
- Adopted despite: `shared/__init__.py` is one more file to edit whenever a shared module gains a public name.
- Adopted despite: an automation cannot react to another context's event by importing its class; it needs a translation into its own context instead.
- Adopted despite: every slice's import path gains a `context` level, and every shared import moves from `{package}.{module}` to `{package}.shared`.

### Option 2: Keep contexts directly under the package, as in ADR024

Contexts stay at `src/{package}/{context}/` with their slices under `slice/{slice}/`, and the horizontal modules stay in the package root. Kept as ported, the template has an independence contract over `{package}.*.slice.*`, a `protected` contract on `health`, `main` and `worker`, and acyclic siblings. The gaps can be closed with the same contracts as Option 1, provided the layers contract names every context, such as `ordering | billing`.

#### Consequences

- Rejected because: as ported, the contracts miss shared code importing a slice unless it forms a cycle, `health` or a context module importing a slice, and any import between bounded contexts.
- Rejected because: as ported, the `protected` contract fails when `health.py` is missing, so every project must create it at setup.
- Rejected because: closing the gaps means naming each context in `pyproject.toml`. Slice commits may not touch that file (ADR024), so every new context needs its own `chore:` commit first, and a fresh project fails the check until its first context exists.
- Rejected despite: it needs no move of existing code, and import paths stay one level shorter.

### Option 3: Horizontal modules flat in the package root

Contexts move under `context/`, but the horizontal modules stay in the package root. One exhaustive layers contract orders everything: `main | worker`, `(health)`, `context`, `(auth) | (supervisor)`, `view`, `application`, `telemetry`, `command | metadata`, `api`.

#### Consequences

- Rejected because: the package root mixes entrypoints, contexts and horizontal code, so the layout does not show which is which.
- Rejected because: the commit-scope guard has to list every shared module by name and keep the list in step with the template.
- Rejected because: the layers contract fixes an order among the horizontal modules that must be edited whenever one is added or its imports change.
- Rejected despite: it catches the same violations as Option 1 in our tests, and imports stay short, such as `{package}.view`.

### Option 4: Underscore-named private modules in `shared/`

The shared modules are renamed `_api.py`, `_application.py` and so on, `shared/__init__.py` re-exports their public names, and a contract on private modules stops code outside `shared/` from importing them.

#### Consequences

- Rejected because: it renames every shared module, and the underscore says in each file name what one contract already enforces.
- Rejected despite: it catches the same violations as Option 1, and the names tell a reader the modules are internal.

## Supporting Material

- import-linter 2.18 contract types https://github.com/import-linter/import-linter/tree/v2.18/docs/contract_types
- import-linter 2.18 `acyclic_siblings` contract, which checks 10 generations by default https://github.com/import-linter/import-linter/blob/v2.18/docs/contract_types/acyclic_siblings.md
- import-linter 2.18 `protected` contract https://github.com/import-linter/import-linter/blob/v2.18/docs/contract_types/protected.md
- import-linter 2.18 `forbidden` contract https://github.com/import-linter/import-linter/blob/v2.18/docs/contract_types/forbidden.md
- ruff 0.17.8 source: `F401`, which treats `from x import y as y` in an `__init__.py` as an explicit re-export https://github.com/astral-sh/ruff/blob/0.17.8/crates/ruff_linter/src/rules/pyflakes/rules/unused_import.rs
- The commit-scope guard's blocked paths, which list five shared modules by name https://github.com/Midnighter/build-kit-pyeventsourcing/blob/d04a94f392461d9d64527e6db57e8b28ea9cb339/templates/build-kit/lib/checks/00-blocked-paths.cjs
