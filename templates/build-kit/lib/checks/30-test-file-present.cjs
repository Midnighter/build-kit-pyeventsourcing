// Based on @eventmodelers/cli 2.1.7, stacks/node. Stack edits are marked "pyeventsourcing:".
'use strict';

// A slice commit that adds/changes a slice.py or projection.py must have the
// slice's acceptance test file — catches the agent skipping the matching build
// skill's test step.

const { execSync } = require('child_process');

// pyeventsourcing: the Python implementation files and test layout.
const IMPLEMENTATION_FILE = /^src\/[^/]+\/context\/([^/]+)\/slice\/([^/]+)\/(?:slice|projection)\.py$/;

module.exports = {
  name: 'test-file-present',
  run(ctx) {
    const testFiles = new Set();
    for (const { status, path: p } of ctx.changes) {
      const m = IMPLEMENTATION_FILE.exec(p);
      if (m && status !== 'D') testFiles.add(`tests/acceptance/${m[1]}/${m[2]}/test_${m[2]}.py`);
    }
    if (testFiles.size === 0) return [];

    let tracked = [];
    try {
      tracked = execSync('git ls-files -- tests/acceptance', { cwd: ctx.repoRoot, encoding: 'utf8' })
        .split('\n')
        .filter(Boolean);
    } catch {
      // best-effort — fall through with whatever's staged
    }
    const known = new Set([...tracked, ...ctx.changes.map((c) => c.path)]);
    // pyeventsourcing: a test file this commit deletes does not count.
    for (const { status, path: p } of ctx.changes) {
      if (status === 'D') known.delete(p);
    }

    return [...testFiles]
      .filter((f) => !known.has(f))
      .map((f) => ({
        path: f,
        reason: 'missing — a slice.py or projection.py needs its acceptance test file',
      }));
  },
};
