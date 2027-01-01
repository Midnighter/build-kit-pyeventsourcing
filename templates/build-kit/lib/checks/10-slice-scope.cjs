// Based on @eventmodelers/cli 2.1.7, stacks/node. Stack edits are marked "pyeventsourcing:".
'use strict';

// Everything staged in a slice commit must belong to that one slice: its own
// folder, its tests, or one of the shared files the build skills tell a slice to
// edit or create. See the *Files to create* section of each skill.

// pyeventsourcing: shared files a slice may add or edit.
const ALLOWED_EXCEPTIONS = [
  /^src\/[^/]+\/main\.py$/, // router, view and supervisor registration
  /^tests\/integration\/conftest\.py$/, // shared ids and auth fixtures
  /^docs\/openapi\.json$/, // regenerated from create_app()
  /^\.build-kit\/\.slices\//, // ui-baseline.json, and the board data the run loop rewrites
  /^\.build-kit\/AGENTS\.md$/, // learnings
];

// pyeventsourcing: shared runtime a slice creates only if absent. Changing an existing one is its own commit.
const NEW_FILES_ONLY = [
  /^src\/[^/]+\/(projection|health|view)\.py$/,
  /^tests\/unit\/test_(projection|view)\.py$/,
  /^tests\/integration\/test_health\.py$/,
];

// pyeventsourcing: the reverse for auth.py — a slice may add a require_* dependency for a new actor
// lane, but creating the module is a `chore:`.
const EDITS_ONLY = [/^src\/[^/]+\/auth\.py$/];

// Captures the context and slice segments so files from two different slices
// in one commit can be told apart — SLICE_PATTERN alone only proves a path is
// *inside some* slice folder, not which one.
const SLICE_KEY_PATTERN = /^src\/[^/]+\/([^/]+)\/slice\/([^/]+)\//; // pyeventsourcing: slice sub-package

// pyeventsourcing: the key is {context}/{slice}, as in the test paths.
function sliceKeyOf(p) {
  const m = p.match(SLICE_KEY_PATTERN);
  return m && `${m[1]}/${m[2]}`;
}

// pyeventsourcing: a slice's tests live outside its folder, and its context holds events.py.
function belongsToSlice({ status, path: p }, sliceKey) {
  const [context, slice] = sliceKey.split('/');
  const inPackage = p.replace(/^src\/[^/]+\//, 'src/');
  return (
    inPackage.startsWith(`src/${context}/slice/${slice}/`) ||
    inPackage === `src/${context}/events.py` ||
    (inPackage === `src/${context}/__init__.py` && status === 'A') || // a new context
    (inPackage === `src/${context}/slice/__init__.py` && status === 'A') || // its first slice
    p.startsWith(`tests/acceptance/${sliceKey}/`) ||
    p === `tests/integration/${context}/test_${slice}.py` ||
    p === `tests/unit/${context}/test_${slice}.py` ||
    p === `tests/unit/test_${slice}.py`
  );
}

module.exports = {
  name: 'slice-scope',
  run(ctx) {
    const violations = [];

    const sliceKeys = new Set();
    for (const { path: p } of ctx.changes) {
      const key = sliceKeyOf(p);
      if (key) sliceKeys.add(key);
    }
    const primarySlice = [...sliceKeys].sort()[0];

    for (const change of ctx.changes) {
      const { status, path: p } = change;
      if (ALLOWED_EXCEPTIONS.some((r) => r.test(p))) continue;
      if (status === 'A' && NEW_FILES_ONLY.some((r) => r.test(p))) continue;
      if (status === 'M' && EDITS_ONLY.some((r) => r.test(p))) continue;
      if (belongsToSlice(change, primarySlice)) continue;

      const key = sliceKeyOf(p);
      violations.push({
        path: p,
        reason: key
          ? `touches slice "${key}" but this commit's scope is "${primarySlice}" — split into separate commits`
          : `not part of slice "${primarySlice}" and not a documented exception — commit it separately`,
      });
    }
    return violations;
  },
};
