'use strict';

const { bindings } = require('./native');
const { check, out } = require('./errors');

const observers = new Map();
let nextId = 1;

function property(env, object, name) {
  return out(slot => bindings.getProperty(env, object, Memory.allocUtf8String(name), slot), name);
}

function call(env, receiver, fn, args) {
  const { argumentsArray } = require('./values');
  return out(slot => bindings.callFunction(env, receiver, fn, args.length,
    argumentsArray(env, args), slot), 'promise observer');
}

// One dispatcher serves every promise. Its address remains live until all
// proxies have been revoked during script teardown.
const dispatch = new NativeCallback((env, info) => {
  const count = Memory.alloc(Process.pointerSize);
  count.writeU64(1);
  const argument = Memory.alloc(Process.pointerSize);
  const data = Memory.alloc(Process.pointerSize);
  check(bindings.getCallbackInfo(env, info, count, argument, ptr(0), data),
    'promise callback');
  const token = data.readPointer();
  const observer = observers.get(token.readU32());
  observer.notify(token.add(4).readU32() !== 0, argument.readPointer());
  observer.detach();
  return out(slot => bindings.getUndefined(env, slot), 'undefined');
}, 'pointer', ['pointer', 'pointer']);

function observe(env, value, notify) {
  const { ArkReference } = require('./values');
  const global = out(slot => bindings.getGlobal(env, slot), 'global');
  const proxyType = property(env, global, 'Proxy');
  const revocable = property(env, proxyType, 'revocable');
  const prototype = property(env, property(env, global, 'Promise'), 'prototype');
  const then = property(env, prototype, 'then');
  const id = nextId++;
  const observer = { notify, tokens: [], revokers: [] };
  observers.set(id, observer);

  function handler(rejected) {
    const token = Memory.alloc(8);
    token.writeU32(id);
    token.add(4).writeU32(rejected ? 1 : 0);
    observer.tokens.push(token);
    const fn = out(slot => bindings.createFunction(env, ptr(0), 0, dispatch, token, slot),
      'promise callback function');
    const empty = out(slot => bindings.createObject(env, slot), 'proxy handler');
    const pair = call(env, proxyType, revocable, [fn, empty]);
    observer.revokers.push(new ArkReference(env, property(env, pair, 'revoke'), false));
    return property(env, pair, 'proxy');
  }

  function detach(native = true) {
    for (const revoke of observer.revokers) {
      if (native) {
        const receiver = out(slot => bindings.getUndefined(env, slot), 'undefined');
        call(env, receiver, revoke.value(env), []);
        check(bindings.deleteReference(env, revoke.ref), 'release promise revoker');
      }
      revoke.ref = null;
    }
    observer.revokers.length = 0;
    observer.tokens.length = 0;
    observers.delete(id);
  }

  observer.detach = detach;

  try {
    const derived = call(env, value, then, [handler(false), handler(true)]);
    // A revoked proxy throws inside Ark. Consume that rejection with an Ark
    // builtin, so late completion never needs a Frida callback after unload.
    const sink = out(slot => bindings.createArray(env, 0, slot), 'rejection sink');
    const push = property(env, sink, 'push');
    const ignore = call(env, push, property(env, push, 'bind'), [sink]);
    call(env, derived, then, [undefined, ignore]);
  } catch (error) {
    detach();
    throw error;
  }
  return { detach };
}

module.exports = { observe };
