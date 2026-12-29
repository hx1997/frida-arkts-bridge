"use strict";

const state = require('./state');
const { bindings } = require('./native');
const { check, out } = require('./errors');
const { HandleScope } = require('./handles');
const promises = require('./promise');
const values = require('./values');
const hooks = require('./hook');
const callbacks = require('./callbacks');
const enumerate = require('./enumerate');

const VM_GETTER_NAMES = [
  '_ZNK15ArkNativeEngine17GetEcmaVmCriticalEv',
  '_ZNK15ArkNativeEngine9GetEcmaVmEv'
];

// OpenHarmony keeps its main-thread event loop in EventRunner::mainRunner_ and
// exposes the runner thread id, which stays 0 until EventRunner::Run() starts.
// ApplicationImpl::PerformAppReady() is called exactly once, right after that,
// so it is the event-driven counterpart of the same readiness state.
const EVENT_RUNNER_MODULES = ['libeventhandler.z.so', 'libeventhandler.so'];
const MAIN_RUNNER_SYMBOL = '_ZN4OHOS10AppExecFwk11EventRunner11mainRunner_E';
const RUNNER_THREAD_ID_SYMBOL = '_ZN4OHOS10AppExecFwk11EventRunner11GetThreadIdEv';
const APP_READY_MODULES = ['libappkit_native.z.so', 'libappkit_native.so'];
const APP_READY_SYMBOL =
  '_ZN4OHOS10AppExecFwk15ApplicationImpl15PerformAppReadyEv';

const READY_RETRY_LIMIT = 100;

let runnerProbe;
let readinessHook = null;
let readinessTimer = null;
let waitingForRuntime = false;
let readyRetries = 0;
let disposal = null;

function findModule(names) {
  for (const name of names) {
    try {
      return Process.getModuleByName(name);
    } catch (error) {
    }
  }
  return null;
}

function probeMainRunner() {
  if (runnerProbe !== undefined) return runnerProbe;
  runnerProbe = null;
  try {
    const module = findModule(EVENT_RUNNER_MODULES);
    if (module !== null) {
      runnerProbe = {
        mainRunner: module.getExportByName(MAIN_RUNNER_SYMBOL),
        getThreadId: new NativeFunction(
          module.getExportByName(RUNNER_THREAD_ID_SYMBOL), 'ulong', ['pointer'])
      };
    }
  } catch (error) {
    runnerProbe = null;
  }
  return runnerProbe;
}

// True once the ArkTS main loop is running. The pre-spawn engine has a runner
// whose thread id is still 0, and creating a thread-safe function for it
// leaves the callback on a loop that is replaced when the app really starts.
function isRuntimeRunning() {
  const probe = probeMainRunner();
  if (probe === null) return true;
  try {
    const runner = probe.mainRunner.readPointer();
    if (runner.isNull()) return false;
    return probe.getThreadId(runner).toNumber() !== 0;
  } catch (error) {
    return true;
  }
}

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

function invokeInScope(env, vm, threadId, callback) {
  const handleScope = new HandleScope();
  const prevScope = state.activeScope;
  const prevArk = state.activeArk;
  const ark = state.contextFactory(env, vm, threadId, handleScope);
  state.activeScope = handleScope;
  state.activeArk = ark;
  let result;
  let isAsync = false;
  try {
    result = callback(ark);
    if (result instanceof Promise) {
      isAsync = true;
      return result.then(
        value => {
          handleScope.escape(value);
          return handleScope.disposeAsync().then(() => value);
        },
        error => handleScope.disposeAsync().then(() => { throw error; })
      );
    }
    handleScope.escape(result);
    return result;
  } finally {
    state.activeScope = prevScope;
    state.activeArk = prevArk;
    if (!isAsync) handleScope.disposeSync(env);
  }
}

function run(env, threadId) {
  const vm = vmFromEnv(env);
  if (state.env !== null && !state.env.equals(env)) {
    throw new Error('More than one ArkTS environment is active');
  }
  state.env = env;
  state.vm = vm;
  state.mainThreadId = Process.getCurrentThreadId();

  const scope = out(slot => bindings.openScope(env, slot), 'open handle scope');
  state.running = true;
  try {
    while (state.pending.length !== 0) {
      const { callback, resolve, reject } = state.pending.shift();
      try {
        resolve(invokeInScope(env, vm, threadId, callback));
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
    if (envPointer.isNull() || state.disposed) return;
    dispatch(envPointer, Process.getCurrentThreadId());
  }, 'void', ['pointer', 'pointer', 'pointer', 'pointer']);

  const name = Memory.allocUtf8String('arkts-bridge');
  const resourceSlot = Memory.alloc(Process.pointerSize);
  check(bindings.createString(env, name, 12, resourceSlot), 'create resource name');

  const tsfnSlot = Memory.alloc(Process.pointerSize);
  check(bindings.createThreadsafeFunction(env, ptr(0), ptr(0),
    resourceSlot.readPointer(), 0, 1, ptr(0), ptr(0), ptr(0), dispatchCallback,
    tsfnSlot), 'create thread-safe function');

  const tsfn = tsfnSlot.readPointer();
  state.tsfn = tsfn;
  state.dispatchCallback = dispatchCallback;
  state.envCleanupHook = new NativeCallback(function () {
    state.disposed = true;
    callbacks.dispose(false);
    hooks.disposeCalls(false);
    promises.dispose(false);
    values.dispose(false);
    enumerate.clearExportCache();
    state.env = null;
    state.vm = null;
    state.tsfn = null;
    state.resolvedVms.clear();
    rejectPending(new Error('ArkTS runtime has been torn down'));
  }, 'void', ['pointer']);
  check(bindings.addEnvCleanupHook(env, state.envCleanupHook, ptr(0)),
    'register env cleanup hook');

  // Normal unload/detach must revoke Ark-held callbacks before GumJS frees
  // their executable closures. Pin only for cleanup, never for pending work.
  Script.bindWeak(state, () => {
    if (state.disposed && disposal === null) return;
    Script.pin();
    const cleanup = disposal !== null ? disposal :
      Promise.all([...state.hooks].map(hook => hook.restore())).then(dispose);
    cleanup.then(() => Script.unpin(), error => {
      // Keep the script alive if native cleanup failed: freeing callbacks
      // while Ark can still reach them would leave dangling entrypoints.
      console.error('Ark bridge unload cleanup failed:', error);
    });
  });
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

function schedulePending() {
  if (state.tsfn === null) return;
  if (state.running) return;
  check(bindings.callThreadsafeFunction(state.tsfn, ptr(0), 0),
    'schedule ArkTS work');
}

function stopWaiting() {
  waitingForRuntime = false;
  if (readinessHook !== null) {
    try {
      readinessHook.detach();
    } catch (error) {
    }
    readinessHook = null;
  }
  if (readinessTimer !== null) {
    clearInterval(readinessTimer);
    readinessTimer = null;
  }
}

function failToStart() {
  stopWaiting();
  rejectPending(new Error('Unable to locate the ArkTS runtime environment'));
}

// ApplicationImpl::PerformAppReady() fires exactly once, after the main loop has
// started and the runtime is fully initialised. If the env is not published
// yet, retry briefly instead of rejecting the queued work.
function markRuntimeReady() {
  stopWaiting();
  readyRetries = 0;
  waitingForRuntime = true;
  const tick = function () {
    readyRetries++;
    if (trySniffedStart()) {
      stopWaiting();
      try {
        schedulePending();
      } catch (error) {
        rejectPending(error);
      }
      return;
    }
    if (state.sniffDisabled || readyRetries >= READY_RETRY_LIMIT) failToStart();
  };
  tick();
  if (waitingForRuntime) readinessTimer = setInterval(tick, 50);
}

// ApplicationImpl::PerformAppReady() returns after the runtime is initialised.
// Poll only on builds that do not export this application-ready event.
function waitForRuntime() {
  if (waitingForRuntime) return;
  waitingForRuntime = true;

  const appkit = findModule(APP_READY_MODULES);
  if (appkit !== null) {
    try {
      readinessHook = Interceptor.attach(appkit.getExportByName(APP_READY_SYMBOL), {
        onLeave() {
          markRuntimeReady();
        }
      });
    } catch (error) {
      readinessHook = null;
    }
  }

  // The runner starts before the forked VM replaces its UV loop. Once the
  // application-ready hook is installed, let that event open the queue.
  if (readinessHook !== null) return;
  readinessTimer = setInterval(() => {
    if (isRuntimeRunning()) markRuntimeReady();
  }, 50);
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
      if (state.tsfn === null) {
        if (waitingForRuntime) return;
        if (!isRuntimeRunning()) {
          waitForRuntime();
          return;
        }
        if (!trySniffedStart()) {
          throw new Error('Unable to locate the ArkTS runtime environment');
        }
      }
      schedulePending();
    } catch (error) {
      const index = state.pending.indexOf(task);
      if (index !== -1) state.pending.splice(index, 1);
      reject(error);
    }
  });
}

function isMainThread() {
  return state.mainThreadId !== null &&
    Process.getCurrentThreadId() === state.mainThreadId;
}

// Synchronous counterpart of perform for code that already runs on the ArkTS
// thread, i.e. inside a perform callback or an ArkTS hook callback.
function performNow(callback) {
  if (state.disposed) throw new Error('Ark bridge has been disposed');
  if (typeof callback !== 'function') {
    throw new TypeError('Ark.performNow expects a function');
  }
  if (state.running) {
    if (!isMainThread()) {
      throw new Error('Ark.performNow must be called on the ArkTS thread');
    }
    return invokeInScope(state.env, state.vm, Process.getCurrentThreadId(), callback);
  }
  if (state.env === null || state.vm === null || !isMainThread()) {
    throw new Error('Ark.performNow must be called on the ArkTS thread');
  }
  const env = state.env;
  const vm = state.vm;
  const threadId = Process.getCurrentThreadId();
  const scope = out(slot => bindings.openScope(env, slot), 'open handle scope');
  try {
    return invokeInScope(env, vm, threadId, callback);
  } finally {
    check(bindings.closeScope(env, scope), 'close handle scope');
  }
}

function dispose() {
  if (disposal !== null) return disposal;
  disposal = new Promise((resolve, reject) => {
    if (state.disposed) {
      reject(new Error('Ark bridge has been disposed'));
      return;
    }
    if (state.tsfn === null && waitingForRuntime) {
      stopWaiting();
      state.disposed = true;
      rejectPending(new Error('Ark bridge has been disposed'));
      resolve();
      return;
    }
    perform(() => {
      if (state.hooks.size !== 0) throw new Error('Restore hooks before disposing');
      callbacks.dispose();
      hooks.disposeCalls();
      promises.dispose();
      values.dispose();
      enumerate.clearExportCache();
      check(bindings.removeEnvCleanupHook(state.env, state.envCleanupHook, ptr(0)), 'remove env cleanup hook');
      stopWaiting();
      state.disposed = true;
      rejectPending(new Error('Ark bridge has been disposed'));
      const tsfn = state.tsfn;
      state.tsfn = null;
      // Publish the acknowledgement before scheduling the release. Otherwise
      // the promise chain below can read null and finish before native cleanup.
      state.finalized = new Promise((done, fail) => {
        // Releasing after dispatch returns keeps its native callback alive.
        setImmediate(() => {
          try {
            const cleanupAddress = bindings.napi.getExportByName(
              '_ZN19NativeSafeAsyncWork7CleanUpEv');
            const listener = Interceptor.attach(cleanupAddress, {
              onEnter(args) {
                this.ours = args[0].equals(tsfn);
              },
              onLeave() {
                if (!this.ours) return;
                setImmediate(() => {
                  listener.detach();
                  done();
                });
              }
            });
            check(bindings.releaseThreadsafeFunction(tsfn, 0), 'release thread-safe function');
          } catch (error) {
            fail(error);
          }
        });
      });
    }).then(() => state.finalized).then(resolve, reject);
  }).catch(error => {
    disposal = null;
    throw error;
  });
  return disposal;
}

function describe() {
  return {
    env: state.env === null ? null : state.env.toString(),
    vm: state.vm === null ? null : state.vm.toString(),
    hooks: state.hooks.size,
    pending: state.pending.length,
    waiting: waitingForRuntime,
    running: state.running,
    mainThread: state.mainThreadId
  };
}

module.exports = {
  perform, performNow, isMainThread, dispose, describe, dispatch, vmFromEnv
};
