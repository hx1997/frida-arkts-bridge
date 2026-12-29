'use strict';

// Entry point of the bundle. Everything ArkTS-specific is reachable from the
// `ark` scope handed to Ark.perform callbacks; the global object holds the
// scheduling and lifecycle API, plus an `ark` template that only exists so the
// REPL can complete `ark.` (the real scope is the callback parameter).
//
//   Ark.perform((ark) => {
//     const Probe = ark.use('entry/src/main/ets/pages/Model', 'Probe');
//     const probe = Probe.$new(5);
//     const hook = probe.$hook('add', (call) => call.callOriginal(call.args[0]) + 1);
//     console.log(probe.add(7));
//   });

const state = require('./state');
const { ArkReference, unwrapHandle } = require('./values');
const { ArkCallback, ArkProxy } = require('./callbacks');
const { wrapReference } = require('./wrap');
const scheduler = require('./scheduler');
const createScope = require('./scope');

state.perform = scheduler.perform;
state.contextFactory = createScope;
state.wrapReference = wrapReference;

const VERSION = '0.3.0';

const enumerate = require('./enumerate');
const backtrace = require('./backtrace');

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
  const unwrapped = unwrapHandle(value);
  if (unwrapped instanceof ArkReference || unwrapped instanceof ArkCallback ||
      unwrapped instanceof ArkProxy) {
    unwrapped.$retain();
    return value;
  }
  throw new TypeError('Ark.retain expects an ArkTS reference, callback, or proxy');
}

function traceMode(options) {
  const mode = typeof options === 'string' ? options :
    (options && options.mode !== undefined ? options.mode : 'raw');
  if (mode !== 'raw' && mode !== 'symbols') {
    throw new TypeError("Ark.backtrace expects mode 'raw' or 'symbols'");
  }
  return mode;
}

function backtraceNow(options) {
  const mode = traceMode(options);
  if (mode === 'symbols') {
    return backtrace.symbols(state.env);
  }
  if (state.env === null || state.vm === null) {
    throw new Error('Ark bridge is not ready');
  }
  if (!scheduler.isMainThread()) {
    throw new Error('Ark.backtrace must be called on the ArkTS thread');
  }
  return backtrace.raw(state.env);
}

const Ark = {
  version: VERSION,
  perform: scheduler.perform,
  performNow: scheduler.performNow,
  backtrace: backtraceNow,
  isMainThread: scheduler.isMainThread,
  dispose: scheduler.dispose,
  describe: scheduler.describe,
  retain,
  Reference: ArkReference,
  Callback: ArkCallback,
  Proxy: ArkProxy,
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

// Frida's REPL resolves the identifier before a dot in the script's global
// scope, so a callback parameter such as `ark` cannot be completed there.
// Expose a template with the same members; the real scope is still the
// parameter handed to Ark.perform, and calls through this one fail fast.
const arkTemplate = createScope(null, null, 0, null);
for (const name of Object.keys(arkTemplate)) {
  if (typeof arkTemplate[name] === 'function') {
    arkTemplate[name] = function () {
      throw new Error('ark is only available inside Ark.perform()');
    };
  }
}
Object.defineProperty(globalThis, 'ark', {
  configurable: true,
  enumerable: false,
  writable: true,
  value: arkTemplate
});

// Keep the module consumable by a bundler as well as by a plain script load.
if (typeof module !== 'undefined' && module.exports) module.exports = Ark;
