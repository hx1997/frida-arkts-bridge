'use strict';

const state = require('./state');
const { bindings } = require('./native');
const { check, out } = require('./errors');

const VM_GETTER_NAMES = [
  '_ZNK15ArkNativeEngine17GetEcmaVmCriticalEv',
  '_ZNK15ArkNativeEngine9GetEcmaVmEv'
];

function engineMethod(names) {
  for (const name of names) {
    const cached = state.resolvedEngineMethods.get(name);
    if (cached !== undefined) return cached;
    const address = bindings.napi.findExportByName(name);
    if (address !== null) {
      state.resolvedEngineMethods.set(name, address);
      return address;
    }
  }
  throw new Error(`Unsupported Ark runtime: ${names.join(' / ')}`);
}

function vmFromEnv(env) {
  const key = env.toString();
  const cached = state.resolvedVms.get(key);
  if (cached !== undefined) return cached;

  const address = engineMethod(VM_GETTER_NAMES);
  const vm = new NativeFunction(address, 'pointer', ['pointer'])(env);
  if (!bindings.getEnv(vm).equals(env)) throw new Error('VM and env disagree');
  state.resolvedVms.set(key, vm);
  return vm;
}

function run(env, threadId) {
  const vm = vmFromEnv(env);
  if (state.env !== null && !state.env.equals(env)) {
    throw new Error('More than one ArkTS environment is active');
  }
  state.env = env;
  state.vm = vm;

  const scope = out(slot => bindings.openScope(env, slot), 'open handle scope');
  state.running = true;
  try {
    while (state.pending.length !== 0) {
      const { callback, resolve, reject } = state.pending.shift();
      try {
        resolve(callback(state.contextFactory(env, vm, threadId)));
      } catch (error) {
        reject(error);
      }
    }
  } finally {
    state.running = false;
    check(bindings.closeScope(env, scope), 'close handle scope');
  }
}

function rejectPending(error) {
  for (const task of state.pending.splice(0)) task.reject(error);
}

function dispatch(env, threadId) {
  try {
    run(env, threadId);
  } catch (error) {
    rejectPending(error);
  }
}

// Work reaches the ArkTS thread through a thread-safe function: napi callbacks
// are bound to that thread, and napi_call_threadsafe_function is the supported
// way to reach it from here.
function startLoop(env) {
  vmFromEnv(env);

  const dispatchCallback = new NativeCallback(function (envPointer, jsCallback, context, data) {
    dispatch(envPointer, Process.getCurrentThreadId());
  }, 'void', ['pointer', 'pointer', 'pointer', 'pointer']);

  const name = Memory.allocUtf8String('arkts-bridge');
  const resourceSlot = Memory.alloc(Process.pointerSize);
  check(bindings.createString(env, name, 12, resourceSlot), 'create resource name');

  const tsfnSlot = Memory.alloc(Process.pointerSize);
  check(bindings.createThreadsafeFunction(env, ptr(0), ptr(0),
    resourceSlot.readPointer(), 0, 1, ptr(0), ptr(0), ptr(0), dispatchCallback,
    tsfnSlot), 'create thread-safe function');

  state.tsfn = tsfnSlot.readPointer();
  state.dispatchCallback = dispatchCallback;
  state.envCleanupHook = new NativeCallback(function () {
    state.env = null;
    state.vm = null;
    state.tsfn = null;
    state.resolvedVms.clear();
    rejectPending(new Error('ArkTS runtime has been torn down'));
  }, 'void', ['pointer']);
  check(bindings.addEnvCleanupHook(env, state.envCleanupHook, ptr(0)),
    'register env cleanup hook');
}

// The runtime keeps its main-thread engine in a process-global slot, so the
// env can be adopted without waiting for one of its napi callbacks.
function findMainEnv() {
  try {
    const symbol = bindings.napi.findExportByName(
      '_ZN12NativeEngine19g_mainThreadEngine_E');
    if (symbol === null) return null;
    const env = symbol.readPointer();
    return env.isNull() ? null : env;
  } catch (error) {
    return null;
  }
}

function trySniffedStart() {
  if (state.sniffDisabled) return false;
  const env = findMainEnv();
  if (env === null) return false;
  try {
    startLoop(env);
    return true;
  } catch (error) {
    state.sniffDisabled = true;
    state.env = null;
    state.vm = null;
    state.tsfn = null;
    return false;
  }
}

function perform(callback) {
  return new Promise((resolve, reject) => {
    if (state.disposed) {
      reject(new Error('Ark bridge has been disposed'));
      return;
    }
    if (typeof callback !== 'function') {
      reject(new TypeError('Ark.perform expects a function'));
      return;
    }
    const task = { callback, resolve, reject };
    state.pending.push(task);
    try {
      if (state.tsfn === null && !trySniffedStart()) {
        const index = state.pending.indexOf(task);
        if (index !== -1) state.pending.splice(index, 1);
        reject(new Error('Unable to locate the ArkTS runtime environment'));
        return;
      }
      if (!state.running) {
        check(bindings.callThreadsafeFunction(state.tsfn, ptr(0), 0),
          'schedule ArkTS work');
      }
    } catch (error) {
      const index = state.pending.indexOf(task);
      if (index !== -1) state.pending.splice(index, 1);
      reject(error);
    }
  });
}

function dispose() {
  return new Promise((resolve, reject) => {
    perform(() => {
      if (state.hooks.size !== 0) throw new Error('Restore hooks before disposing');
      state.disposed = true;
      rejectPending(new Error('Ark bridge has been disposed'));
      if (state.tsfn !== null) {
        check(bindings.releaseThreadsafeFunction(state.tsfn, 0),
          'release thread-safe function');
        state.tsfn = null;
      }
      // Keep the callback alive until the released function has returned.
      setTimeout(resolve, 0);
    }).catch(reject);
  });
}

function describe() {
  return {
    env: state.env === null ? null : state.env.toString(),
    vm: state.vm === null ? null : state.vm.toString(),
    hooks: state.hooks.size,
    pending: state.pending.length
  };
}

module.exports = { perform, dispose, describe, dispatch, vmFromEnv };