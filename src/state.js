'use strict';

// Mutable state shared by the modules. Keeping it in one object makes the
// lifecycle (perform, dispatch, dispose) explicit instead of relying on module
// level variables scattered across the bundle.
module.exports = {
  env: null,
  vm: null,
  loopHandle: null,
  asyncCallback: null,
  closeCallback: null,
  seedListener: null,
  running: false,
  disposed: false,
  pending: [],
  hooks: new Set(),
  resolvedEngineMethods: new Map(),
  resolvedVms: new Map(),
  perform: null,
  contextFactory: null
};