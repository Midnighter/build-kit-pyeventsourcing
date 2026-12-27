// Based on @eventmodelers/cli 2.1.7, stacks/node. Stack edits are marked "pyeventsourcing:".
'use strict';

// Rejects a slice commit that touches shared infra which must never change from
// slice work: the package manifest/lock files (no new/changed dependencies) and
// the shared runtime, which each skill's Step 0 commits on its own as a `chore:`.

// pyeventsourcing: the Python manifest, lock files and shared runtime modules.
const BLOCKED = [
  {
    pattern: /^(pyproject\.toml|requirements\.txt|requirements\/.*)$/,
    reason: 'dependency/package manifest changes are not allowed from a slice commit',
  },
  {
    pattern: /^src\/[^/]+\/(api|application|command|metadata|telemetry)\.py$/,
    reason: 'shared runtime is never written by slice work — commit it on its own as a chore:',
  },
];

module.exports = {
  name: 'blocked-paths',
  run(ctx) {
    const violations = [];
    for (const { path: p } of ctx.changes) {
      const hit = BLOCKED.find((b) => b.pattern.test(p));
      if (hit) violations.push({ path: p, reason: hit.reason });
    }
    return violations;
  },
};
