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

const Ark = {
  version: VERSION,
  perform: scheduler.perform,
  dispose: scheduler.dispose,
  describe: scheduler.describe,
  Reference: ArkReference,
  runtime: 'arkts'
};

globalThis.Ark = Ark;

// Keep the module consumable by a bundler as well as by a plain script load.
if (typeof module !== 'undefined' && module.exports) module.exports = Ark;