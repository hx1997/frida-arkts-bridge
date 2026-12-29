'use strict';

const state = require('./state');
const { bindings } = require('./native');
const { check, out } = require('./errors');
const {
  argumentsArray,
  toValue,
  fromValue,
  readBytes,
  writeBytes,
  registerWrapper,
  unwrapHandle,
  ArkReference
} = require('./values');
const { inspectObject, dumpValue, classNameOf } = require('./inspect');

// Invoke a method found on the prototype chain above `receiver`'s own prototype
// while binding `this` to `receiver`.
function invokeSuper(env, receiver, methodName, args, scope) {
  const target = toValue(env, receiver);
  const global = out(slot => bindings.getGlobal(env, slot), 'global');
  const objectCtor = out(slot => bindings.getProperty(env, global,
    Memory.allocUtf8String('Object'), slot), 'Object');
  const getProto = out(slot => bindings.getProperty(env, objectCtor,
    Memory.allocUtf8String('getPrototypeOf'), slot), 'Object.getPrototypeOf');
  const protoOf = val => out(slot => bindings.callFunction(env, objectCtor, getProto,
    1, argumentsArray(env, [val]), slot), 'getPrototypeOf');

  const firstProto = protoOf(target);
  const kind = Memory.alloc(4);
  check(bindings.typeOf(env, firstProto, kind), 'prototype type');
  if (kind.readS32() !== 6) {
    throw new TypeError(`Cannot resolve superclass method ${methodName}`);
  }
  const superProto = protoOf(firstProto);
  check(bindings.typeOf(env, superProto, kind), 'super prototype type');
  if (kind.readS32() !== 6) {
    throw new TypeError(`Object has no superclass prototype for ${methodName}`);
  }
  const method = out(slot => bindings.getProperty(env, superProto,
    Memory.allocUtf8String(methodName), slot), `super.${methodName}`);
  check(bindings.typeOf(env, method, kind), 'super method type');
  if (kind.readS32() !== 7) {
    throw new TypeError(`Superclass member ${methodName} is not a function`);
  }
  const result = out(slot => bindings.callFunction(env, target, method, args.length,
    argumentsArray(env, args), slot), `super.${methodName}`);
  return fromValue(env, result, scope);
}

// Wrap an ArkReference in a `$`-namespaced Proxy:
// - `$`-prefixed operations stay on the bridge (`$get`, `$set`, `$inspect`,
//   `$dump`, `$new`, `$super`, `$readBytes`, `$hook`, `$retain`, `$release`, ...).
// - All other string properties forward directly as ArkTS method calls.
// - `then`, `toJSON`, and Symbols stay local so `await` never misidentifies
//   a wrapped object as a Promise thenable.
function wrapReference(ark, target) {
  const raw = unwrapHandle(target);
  const ref = raw instanceof ArkReference ? raw : ark.cast(raw);
  const env = ark.env;
  const scope = ark._scope;

  let cachedClassName = null;
  let superProxy = null;

  const facade = {
    $ref: ref,
    $unwrap() {
      return ref;
    },
    get $className() {
      if (cachedClassName === null) cachedClassName = classNameOf(env, ref);
      return cachedClassName;
    },
    $get(name) {
      return ark.property(ref, String(name));
    },
    $set(name, value) {
      ark.set(ref, String(name), value);
    },
    $has(name) {
      return ark.hasOwn(ref, String(name));
    },
    $delete(name) {
      return ark.delete(ref, String(name));
    },
    $keys() {
      return ark.names(ref);
    },
    $methods() {
      return ark.methods(ref);
    },
    $statics() {
      return ark.statics(ref);
    },
    $inspect(options) {
      return inspectObject(env, ref, options);
    },
    $dump(options) {
      return dumpValue(env, ref, options);
    },
    $invoke(name, ...args) {
      return ark.call(ref, String(name), ...args);
    },
    $call(...args) {
      return ark.invoke(ref, undefined, ...args);
    },
    $apply(receiver, args = []) {
      return ark.invoke(ref, receiver, ...args);
    },
    $new(...args) {
      const created = ark.construct(ref, ...args);
      return created instanceof ArkReference ? wrapReference(ark, created) : created;
    },
    get $super() {
      if (superProxy === null) {
        superProxy = new Proxy(Object.create(null), {
          get(_, prop) {
            if (typeof prop !== 'string' || prop === 'then' || prop === 'toJSON') {
              return undefined;
            }
            return (...args) => invokeSuper(env, ref, prop, args, state.activeScope || scope);
          }
        });
      }
      return superProxy;
    },
    $sameObject(other) {
      const eq = Memory.alloc(1);
      check(bindings.strictEquals(env, toValue(env, ref), toValue(env, other), eq),
        'strictEquals');
      return eq.readU8() !== 0;
    },
    $instanceOf(ctor) {
      if (bindings.instanceOf === null) {
        throw new Error('napi_instanceof is not available on this runtime');
      }
      const res = Memory.alloc(1);
      check(bindings.instanceOf(env, toValue(env, ref), toValue(env, ctor), res),
        'instanceof');
      return res.readU8() !== 0;
    },
    $readBytes(offset, length) {
      return readBytes(env, ref, offset, length);
    },
    $writeBytes(data, offset) {
      return writeBytes(env, ref, data, offset);
    },
    $hook(name, replacement) {
      return ark.hook(ref, name, replacement);
    },
    $retain() {
      ref.$retain();
      return proxy;
    },
    $release() {
      return ref.release();
    },
    release() {
      return ref.release();
    },
    toString() {
      return `[ArkTS ${facade.$className}]`;
    }
  };

  if (typeof Symbol.asyncDispose === 'symbol') {
    facade[Symbol.asyncDispose] = function () {
      return ref.release();
    };
  }

  const proxy = new Proxy(facade, {
    get(obj, prop) {
      if (typeof prop !== 'string' || prop === 'then' || prop === 'toJSON') {
        if (prop === 'then' || prop === 'toJSON') return undefined;
        const val = Reflect.get(obj, prop, obj);
        return typeof val === 'function' ? val.bind(obj) : val;
      }
      if (prop === 'toString' || prop === 'release' ||
          (prop.startsWith('$') && Object.prototype.hasOwnProperty.call(obj, prop))) {
        const val = Reflect.get(obj, prop, obj);
        return typeof val === 'function' ? val.bind(obj) : val;
      }
      return (...args) => ark.call(ref, prop, ...args);
    }
  });

  registerWrapper(proxy, ref);
  return proxy;
}

module.exports = { wrapReference };
