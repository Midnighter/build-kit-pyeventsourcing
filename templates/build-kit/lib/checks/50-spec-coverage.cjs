// Based on @eventmodelers/cli 2.1.7, stacks/node. Stack edits are marked "pyeventsourcing:".
'use strict';

// Heuristic: a slice's acceptance test file must have at least as many
// `def test_` functions as slice.json has `specifications[]` entries. Doesn't
// verify each spec is actually tested (that would need matching scenario
// content, not just count), just that nobody's silently short a test case.
// Skipped (not blocked) when slice.json can't be found or has no
// specifications[] array.

const fs = require('fs');
const path = require('path');
const { findSliceJson } = require('../util/find-slice.cjs');

// pyeventsourcing: specifications become the acceptance tests; integration tests cover the API.
const TEST_FILE = /^tests\/acceptance\/([^/]+)\/([^/]+)\/test_\2\.py$/;
const TEST_FUNCTION = /^\s*(?:async\s+)?def\s+test_/gm;

module.exports = {
  name: 'spec-coverage',
  run(ctx) {
    const violations = [];

    for (const { path: p } of ctx.changes) {
      const m = TEST_FILE.exec(p);
      if (!m) continue;
      const [, context, sliceName] = m;

      const slice = findSliceJson(ctx.repoRoot, context, sliceName);
      if (!slice || !Array.isArray(slice.specifications) || slice.specifications.length === 0) continue;

      let content;
      try {
        content = fs.readFileSync(path.join(ctx.repoRoot, p), 'utf8');
      } catch {
        continue; // deleted — nothing to check
      }

      const specCount = slice.specifications.length;
      const testCount = (content.match(TEST_FUNCTION) || []).length;

      if (testCount < specCount) {
        violations.push({
          path: p,
          reason: `slice.json declares ${specCount} specification(s) but this test file only has ${testCount} test function(s)`,
        });
      }
    }

    return violations;
  },
};
