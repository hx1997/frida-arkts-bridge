'use strict';

const state = require('./state');
const { bindings } = require('./native');
const { check, out } = require('./errors');
const { observe } = require('./promise-observer');

const records = new Set();
const hostRecords = new WeakMap();
const controllers = new WeakMap();

function forget(record, native = true) {
  records.delete(record);
  if (record.observer !== undefined) record.observer.detach(native);
  const ref = record.reference.ref;
  record.reference.ref = null;
  if (ref !== null && native) check(bindings.deleteReference(record.env, ref), 'release promise');
  Script.unbindWeak(record.weakId);
}

function register(record, promise) {
  record.host = new WeakRef(promise);
  record.weakId = Script.bindWeak(promise, () => {
    if (record.reference.ref === null || state.disposed) return;
    // Pending outgoing promises are held by their source until settlement.
    // Their weak callback can run during unload: leave disposal to reject
    // the native deferred before releasing its last reference.
    if (record.deferred !== undefined && record.deferred !== null) return;
    state.perform(() => forget(record)).catch(error => {
      if (!state.disposed) console.error(error);
    });
  });
  records.add(record);
  hostRecords.set(promise, record);
}

function settleHost(record, rejected, result) {
  if (!record.pending) return;
  record.pending = false;
  const host = record.host.deref();
  const controller = controllers.get(host);
  if (controller === undefined) return;
  controllers.delete(host);
  if (rejected) controller.reject(result);
  else controller.resolve(result);
}

function fromArk(env, value) {
  const same = Memory.alloc(1);
  for (const record of records) {
    const host = record.host.deref();
    if (host === undefined || !record.env.equals(env)) continue;
    check(bindings.strictEquals(env, value, record.reference.value(env), same), 'compare promises');
    if (same.readU8() !== 0) return host;
  }

  const { ArkReference } = require('./values');
  const record = { env, reference: new ArkReference(env, value, false), pending: true };
  let controller;
  const promise = new Promise((resolve, reject) => {
    controller = { resolve, reject };
  });
  controllers.set(promise, controller);
  register(record, promise);
  try {
    record.observer = observe(env, value, (rejected, result) => {
      const { fromValue } = require('./values');
      try {
        settleHost(record, rejected, fromValue(env, result));
      } catch (error) {
        settleHost(record, true, error);
      }
    });
  } catch (error) {
    settleHost(record, true, error);
    forget(record);
  }
  return promise;
}

function settleArk(record, rejected, result) {
  if (record.deferred === null) return;
  return state.perform(() => {
    if (record.deferred === null) return;
    const { toValue } = require('./values');
    let value;
    try {
      value = toValue(record.env, result);
    } catch (error) {
      value = toValue(record.env, error);
      rejected = true;
    }
    const settle = rejected ? bindings.rejectDeferred : bindings.resolveDeferred;
    check(settle(record.env, record.deferred, value), 'settle promise');
    record.deferred = null;
    record.source = null;
  }).catch(error => {
    if (!state.disposed) console.error(error);
  });
}

function toArk(env, promise) {
  const existing = hostRecords.get(promise);
  if (existing !== undefined && existing.reference.ref !== null) {
    // Returning the original ArkTS promise also consumes the host mirror.
    promise.catch(() => {});
    return existing.reference.value(env);
  }

  const { ArkReference } = require('./values');
  const deferred = Memory.alloc(Process.pointerSize);
  const value = out(slot => bindings.createPromise(env, deferred, slot), 'create promise');
  const record = {
    env,
    reference: new ArkReference(env, value, false),
    deferred: deferred.readPointer(),
    source: promise
  };
  register(record, promise);
  try {
    Promise.prototype.then.call(promise,
      result => settleArk(record, false, result), error => settleArk(record, true, error));
  } catch (error) {
    settleArk(record, true, error);
  }
  return value;
}

function dispose(native = true) {
  const error = new Error('Ark bridge has been disposed');
  for (const record of records) {
    settleHost(record, true, error);
    if (record.deferred !== undefined && record.deferred !== null) {
      if (native) {
        const { toValue } = require('./values');
        check(bindings.rejectDeferred(record.env, record.deferred,
          toValue(record.env, error)), 'dispose promise');
      }
      record.deferred = null;
      record.source = null;
    }
    forget(record, native);
  }
}

module.exports = { fromArk, toArk, dispose };
