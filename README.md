# build-kit-pyeventsourcing

Real-time Claude agent + skill kit for the [Eventmodelers](https://eventmodelers.ai) platform. Connect your board to a fully autonomous coding agent that picks up slice status changes, implements the code, and marks work done — all without manual intervention.

---

## How it works

```
Board (Eventmodelers)
  │  slice changes
  ▼
Realtime agent
  │  keeps .build-kit/.slices/ up to date
  │  queues other changes as tasks ("Planned" goes to step 3)
  ▼
ralph loop, each iteration:
  1. settles claims left over from an interrupted build
  2. runs the oldest queued task (prompt.md)
  3. claims the first "Planned" slice → "InProgress"
     and builds it (backend-prompt.md)
     → runs /build-state-change, /build-state-view, or /build-automation
     → runs the slice checks
     → commits, merges to main
     → records the outcome with `slice-status`
  4. settles the claim
     ├─ outcome recorded → pushes it to the board
     └─ no outcome       → discards the attempt, back to "Planned"
```

The loop takes slices from the current context first. Five failed attempts in a row mark a slice `Blocked`. If you move a slice on the board while it is being built, your status stays.

Discarding an attempt removes its uncommitted changes and new `feature/*` branches. Commits already on the starting branch stay, and nothing is discarded if you had uncommitted changes when the build started.

---

## Step 1 — Install

Install the build-kit with the [eventmodelers CLI](https://github.com/Nebulit-GmbH/Eventmodelers-Build-Kits/blob/main/eventmodelers-cli/README.md):

```sh
npx @eventmodelers/cli init --stack pyeventsourcing --git https://github.com/Midnighter/build-kit-pyeventsourcing
```

You can then run the realtime and build agent with the following command:

```sh
npx @eventmodelers/cli run
```

### Try it without a board

`--demo` adds a shopping cart model with 16 `Planned` slices. If the installer asks for credentials, choose *Skip for now*, then run the loop with `--local`, which never contacts the board:

```sh
npx @eventmodelers/cli init --stack pyeventsourcing --git https://github.com/Midnighter/build-kit-pyeventsourcing --demo
npx @eventmodelers/cli run --local
```

### Hand over to a UI kit

With `--handover`, state change and state view slices publish their API contract to the board and end at `Waiting` instead of `Done`, ready for a UI build kit. Pass it to `init` to save it for the project, or to `run` for that run only.

