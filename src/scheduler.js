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

function startLoop(env) {
  vmFromEnv(env);
  const loop = out(slot => bindings.getLoop(env, slot), 'get UV loop');
  // UV_ASYNC is handle type 1.
  const handle = Memory.alloc(bindings.asyncSize(1));
  const callback = new NativeCallback(() => dispatch(env, Process.getCurrentThreadId()),
    'void', ['pointer']);
  check(bindings.asyncInit(loop, handle, callback), 'initialize UV async');
  state.loopHandle = handle;
  state.asyncCallback = callback;
}

// The first napi callback on the ArkTS thread is used to learn the env and to
// start the uv handle that lets the host schedule work onto that loop.
function seed() {
  if (state.seedListener !== null) return;
  let seeded = false;
  state.seedListener = Interceptor.attach(
    bindings.napi.getExportByName('napi_get_cb_info'), {
      onEnter(args) {
        if (seeded) return;
        seeded = true;
        const env = args[0];
        let error;
        try {
          startLoop(env);
          dispatch(env, this.threadId);
        } catch (cause) {
          error = cause;
        } finally {
          // Detach after the intercepted call returns. On initialization
          // failure, reject this batch once a new batch can attach a listener.
          setTimeout(() => {
            state.seedListener.detach();
            state.seedListener = null;
            if (error !== undefined) rejectPending(error);
          }, 0);
        }
      }
    });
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
      if (state.loopHandle === null) seed();
      else if (!state.running) check(bindings.asyncSend(state.loopHandle),
        'schedule ArkTS work');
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
      state.closeCallback = new NativeCallback(() => {
        // Keep the native callback alive until it has returned. The caller
        // may unload this script as soon as the promise resolves.
        setTimeout(() => {
          state.loopHandle = null;
          state.asyncCallback = null;
          state.closeCallback = null;
          resolve();
        }, 0);
      }, 'void', ['pointer']);
      bindings.asyncClose(state.loopHandle, state.closeCallback);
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