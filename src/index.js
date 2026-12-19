'use strict';

// Entry point of the bundle. Everything ArkTS-specific is reachable from the
// `ark` scope handed to Ark.perform callbacks; the global object only holds
// the scheduling and lifecycle API, mirroring frida-java-bridge.
//
//   Ark.perform((ark) => {
//     const Model = ark.module('com.example/entry', 'entry/src/main/ets/pages/Model');
//     const Probe = ark.use(Model, 'Probe');
//     const probe = ark.construct(Probe, 5);
//     const hook = ark.hook(probe, 'add', (call) => call.callOriginal(call.args[0]) + 1);
//   });

const state = require('./state');
const { ArkReference } = require('./values');
const scheduler = require('./scheduler');
const createScope = require('./scope');

state.perform = scheduler.perform;
state.contextFactory = createScope;

const VERSION = '0.2.0';

const enumerate = require('./enumerate');

// Synchronous lookups for interactive use. Both read runtime state directly and
// never need the ArkTS thread, so a REPL shows the returned array itself instead
// of a Promise. Anything that touches JS values still goes through Ark.perform.
function modules() {
  return enumerate.modules();
}

function records(moduleName) {
  if (typeof moduleName !== 'string' || moduleName.length === 0) {
    throw new Error('Ark.records requires a module name');
  }
  return enumerate.records(undefined, moduleName);
}

function retain(value) {
  if (value instanceof ArkReference) return value;
  throw new TypeError('Ark.retain expects an ArkTS reference');
}

const Ark = {
  version: VERSION,
  perform: scheduler.perform,
  performNow: scheduler.performNow,
  isMainThread: scheduler.isMainThread,
  dispose: scheduler.dispose,
  describe: scheduler.describe,
  retain,
  Reference: ArkReference,
  runtime: 'arkts',
  modules,
  records
};

Object.defineProperty(Ark, 'available', {
  enumerable: true,
  get() {
    return state.env !== null && state.vm !== null;
  }
});

globalThis.Ark = Ark;

// Keep the module consumable by a bundler as well as by a plain script load.
if (typeof module !== 'undefined' && module.exports) module.exports = Ark;