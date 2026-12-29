'use strict';

const state = require('./state');
const { bindings, utf8Length } = require('./native');
const { check, out } = require('./errors');
const { HandleScope } = require('./handles');
const {
  argumentsArray,
  toValue,
  fromValue,
  ArkReference,
  trackInScope
} = require('./values');

const activeCallbacks = new Map();
const activeProxies = new Set();
let nextId = 1;

function getProp(env, object, name) {
  return out(slot => bindings.getProperty(env, object, Memory.allocUtf8String(name), slot), name);
}

function callFn(env, receiver, fn, args) {
  return out(slot => bindings.callFunction(env, receiver, fn, args.length,
    argumentsArray(env, args), slot), 'callback helper');
}

// Single shared NativeCallback serves all user callbacks and proxy methods.
// Every ArkTS-facing entrypoint is wrapped in a revocable Proxy so unloading
// or releasing revokes reachability before GumJS frees this closure.
const dispatcher = new NativeCallback((callEnv, info) => {
  const countSlot = Memory.alloc(Process.pointerSize);
  countSlot.writeU64(0);
  const dataSlot = Memory.alloc(Process.pointerSize);
  if (bindings.getCallbackInfo(callEnv, info, countSlot, ptr(0), ptr(0), dataSlot) !== 0) {
    bindings.throwError(callEnv, ptr(0), Memory.allocUtf8String('Failed to read callback info'));
    return ptr(0);
  }
  const token = dataSlot.readPointer();
  const id = token.isNull() ? 0 : token.readU32();
  const entry = activeCallbacks.get(id);
  if (entry === undefined || entry._released || state.disposed) {
    bindings.throwError(callEnv, ptr(0), Memory.allocUtf8String('Ark callback has been released'));
    return ptr(0);
  }

  const argc = countSlot.readU64().toNumber();
  const argv = Memory.alloc(Math.max(argc, 1) * Process.pointerSize);
  const thisSlot = Memory.alloc(Process.pointerSize);
  countSlot.writeU64(argc);
  if (bindings.getCallbackInfo(callEnv, info, countSlot, argv, thisSlot, ptr(0)) !== 0) {
    bindings.throwError(callEnv, ptr(0), Memory.allocUtf8String('Failed to read callback arguments'));
    return ptr(0);
  }

  const cbScope = new HandleScope();
  const prevScope = state.activeScope;
  const prevRunning = state.running;
  state.activeScope = cbScope;
  state.running = true;
  let asyncResult = false;
  try {
    const args = [];
    for (let i = 0; i < argc; i++) {
      args.push(fromValue(callEnv, argv.add(i * Process.pointerSize).readPointer(), cbScope));
    }
    const receiver = fromValue(callEnv, thisSlot.readPointer(), cbScope);
    const result = entry.fn.apply(receiver, args);
    if (result instanceof Promise) {
      asyncResult = true;
      const cleanup = () => { cbScope.disposeAsync(); };
      Promise.prototype.then.call(result, cleanup, cleanup);
    } else {
      cbScope.escape(result);
    }
    return toValue(callEnv, result);
  } catch (error) {
    console.error('ArkTS callback error:', error && error.stack ? error.stack : error);
    bindings.throwError(callEnv, ptr(0),
      Memory.allocUtf8String(String((error && error.message) || error)));
    return ptr(0);
  } finally {
    state.activeScope = prevScope;
    state.running = prevRunning;
    if (!asyncResult) cbScope.disposeSync(callEnv);
  }
}, 'pointer', ['pointer', 'pointer']);

class ArkCallback {
  constructor(env, fn, name) {
    if (typeof fn !== 'function') {
      throw new TypeError('ark.callback expects a function');
    }
    this._isArkHandle = true;
    this.env = env;
    this.fn = fn;
    this.id = nextId++;
    this._scope = null;
    this._released = false;

    this.token = Memory.alloc(8);
    this.token.writeU32(this.id);

    const fnName = typeof name === 'string' && name.length > 0 ? name : 'arkCallback';
    const nativeFn = out(slot => bindings.createFunction(env,
      Memory.allocUtf8String(fnName), utf8Length(fnName), dispatcher, this.token, slot),
      'create callback function');

    const global = out(slot => bindings.getGlobal(env, slot), 'global');
    const proxyType = getProp(env, global, 'Proxy');
    const revocable = getProp(env, proxyType, 'revocable');
    const empty = out(slot => bindings.createObject(env, slot), 'callback proxy handler');
    const pair = callFn(env, proxyType, revocable, [nativeFn, empty]);

    this._proxyRef = new ArkReference(env, getProp(env, pair, 'proxy'), false);
    this._revokeRef = new ArkReference(env, getProp(env, pair, 'revoke'), false);
    activeCallbacks.set(this.id, this);
  }

  value(env) {
    if (this._released || this._proxyRef === null || !this.env.equals(env)) {
      throw new Error('Callback belongs to another env or was released');
    }
    return this._proxyRef.value(env);
  }

  $retain() {
    if (this._scope !== null) this._scope.untrack(this);
    return this;
  }

  _detachLocal() {
    this._released = true;
    if (this._scope !== null) this._scope.untrack(this);
    activeCallbacks.delete(this.id);
    if (this._proxyRef !== null) {
      this._proxyRef._detachLocal();
      this._proxyRef = null;
    }
    if (this._revokeRef !== null) {
      this._revokeRef._detachLocal();
      this._revokeRef = null;
    }
    this.token = null;
    this.fn = null;
  }

  _releaseSync(env) {
    if (this._released) return;
    const targetEnv = env || this.env;
    const revokeRef = this._revokeRef;
    const proxyRef = this._proxyRef;
    this._released = true;
    if (this._scope !== null) this._scope.untrack(this);
    activeCallbacks.delete(this.id);
    this._revokeRef = null;
    this._proxyRef = null;
    this.token = null;
    this.fn = null;

    if (targetEnv !== null && revokeRef !== null && revokeRef.ref !== null) {
      try {
        const undef = out(slot => bindings.getUndefined(targetEnv, slot), 'undefined');
        callFn(targetEnv, undef, revokeRef.value(targetEnv), []);
      } catch (_) {}
      try { revokeRef._releaseSync(targetEnv); } catch (_) {}
    }
    if (targetEnv !== null && proxyRef !== null && proxyRef.ref !== null) {
      try { proxyRef._releaseSync(targetEnv); } catch (_) {}
    }
  }

  release() {
    if (this._released) return Promise.resolve();
    if (this.releasing !== undefined) return this.releasing;
    if (state.running && state.env !== null && this.env.equals(state.env)) {
      this._releaseSync(state.env);
      return Promise.resolve();
    }
    this.releasing = state.perform(() => {
      this._releaseSync(this.env);
    }).finally(() => {
      this.releasing = undefined;
    });
    return this.releasing;
  }

  $release() {
    return this.release();
  }
}

class ArkProxy {
  constructor(env, spec) {
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new TypeError('ark.createProxy expects an object of methods/properties');
    }
    this._isArkHandle = true;
    this.env = env;
    this._scope = null;
    this._released = false;
    this._callbacks = [];

    const obj = out(slot => bindings.createObject(env, slot), 'create proxy object');
    try {
      for (const [key, item] of Object.entries(spec)) {
        if (typeof item === 'function') {
          const cb = new ArkCallback(env, item, key);
          this._callbacks.push(cb);
          check(bindings.setProperty(env, obj, Memory.allocUtf8String(key), cb.value(env)),
            `set proxy method ${key}`);
        } else {
          check(bindings.setProperty(env, obj, Memory.allocUtf8String(key), toValue(env, item)),
            `set proxy property ${key}`);
        }
      }
      this._objectRef = new ArkReference(env, obj, false);
      activeProxies.add(this);
    } catch (error) {
      for (const cb of this._callbacks) cb._releaseSync(env);
      this._callbacks.length = 0;
      throw error;
    }
  }

  value(env) {
    if (this._released || this._objectRef === null || !this.env.equals(env)) {
      throw new Error('Proxy object belongs to another env or was released');
    }
    return this._objectRef.value(env);
  }

  $retain() {
    if (this._scope !== null) this._scope.untrack(this);
    return this;
  }

  _detachLocal() {
    this._released = true;
    if (this._scope !== null) this._scope.untrack(this);
    activeProxies.delete(this);
    for (const cb of this._callbacks) cb._detachLocal();
    this._callbacks.length = 0;
    if (this._objectRef !== null) {
      this._objectRef._detachLocal();
      this._objectRef = null;
    }
  }

  _releaseSync(env) {
    if (this._released) return;
    const targetEnv = env || this.env;
    const objectRef = this._objectRef;
    const cbs = this._callbacks.slice();
    this._released = true;
    if (this._scope !== null) this._scope.untrack(this);
    activeProxies.delete(this);
    this._objectRef = null;
    this._callbacks.length = 0;

    for (const cb of cbs) {
      try { cb._releaseSync(targetEnv); } catch (_) {}
    }
    if (targetEnv !== null && objectRef !== null && objectRef.ref !== null) {
      try { objectRef._releaseSync(targetEnv); } catch (_) {}
    }
  }

  release() {
    if (this._released) return Promise.resolve();
    if (this.releasing !== undefined) return this.releasing;
    if (state.running && state.env !== null && this.env.equals(state.env)) {
      this._releaseSync(state.env);
      return Promise.resolve();
    }
    this.releasing = state.perform(() => {
      this._releaseSync(this.env);
    }).finally(() => {
      this.releasing = undefined;
    });
    return this.releasing;
  }

  $release() {
    return this.release();
  }
}

if (typeof Symbol.asyncDispose === 'symbol') {
  ArkCallback.prototype[Symbol.asyncDispose] = function () { return this.release(); };
  ArkProxy.prototype[Symbol.asyncDispose] = function () { return this.release(); };
}

function createCallback(env, fn, name, scope) {
  return trackInScope(new ArkCallback(env, fn, name), scope);
}

function createProxy(env, spec, scope) {
  return trackInScope(new ArkProxy(env, spec), scope);
}

function dispose(native = true) {
  for (const proxy of Array.from(activeProxies)) {
    if (native) proxy._releaseSync(proxy.env);
    else proxy._detachLocal();
  }
  activeProxies.clear();
  for (const cb of Array.from(activeCallbacks.values())) {
    if (native) cb._releaseSync(cb.env);
    else cb._detachLocal();
  }
  activeCallbacks.clear();
}

module.exports = {
  createCallback,
  createProxy,
  ArkCallback,
  ArkProxy,
  dispose
};
