'use strict';

// Mutable state shared by the modules. Keeping it in one object makes the
// lifecycle (perform, dispatch, dispose) explicit instead of relying on module
// level variables scattered across the bundle.
module.exports = {
  env: null,
  vm: null,
  tsfn: null,
  dispatchCallback: null,
  finalized: null,
  envCleanupHook: null,
  sniffDisabled: false,
  running: false,
  mainThreadId: null,
  disposed: false,
  pending: [],
  hooks: new Set(),
  resolvedEngineMethods: new Map(),
  resolvedVms: new Map(),
  activeScope: null,
  activeArk: null,
  wrapReference: null,
  perform: null,
  contextFactory: null
};
