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
  isWrapped,
  unwrapHandle,
  ArkReference
} = require('./values');
const { inspectObject, dumpValue, classNameOf } = require('./inspect');

function activeArk(ref) {
  if (state.activeArk !== null) return state.activeArk;
  if (state.vm !== null && state.contextFactory !== null) {
    return state.contextFactory(ref.env, state.vm,
      Process.getCurrentThreadId(), state.activeScope);
  }
  throw new Error('ArkTS bridge is not active');
}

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

// Wrap an ArkReference in a `$`-namespaced Proxy whose target is the
// ArkReference itself (`proxy instanceof Ark.Reference === true`):
// - `$`-prefixed operations stay on the bridge (`$get`, `$set`, `$inspect`,
//   `$dump`, `$new`, `$super`, `$readBytes`, `$writeBytes`, `$hook`, `$retain`,
//   `$release`, `$unwrap`, `$ref`, ...).
// - All other string properties forward directly as ArkTS method calls.
// - `then`, `toJSON`, and Symbols stay local so `await` never misidentifies
//   a wrapped object as a Promise thenable.
function wrapReference(target) {
  if (isWrapped(target)) return target;
  const raw = unwrapHandle(target);
  if (!(raw instanceof ArkReference)) {
    throw new TypeError('wrapReference expects an ArkReference');
  }
  const ref = raw;
  const env = ref.env;

  let cachedClassName = null;
  let superProxy = null;

  const meta = {
    $ref: ref,
    $unwrap() {
      return ref;
    },
    get $className() {
      if (cachedClassName === null) cachedClassName = classNameOf(env, ref);
      return cachedClassName;
    },
    $get(name) {
      return activeArk(ref).property(ref, String(name));
    },
    $set(name, value) {
      activeArk(ref).set(ref, String(name), value);
    },
    $has(name) {
      return activeArk(ref).hasOwn(ref, String(name));
    },
    $delete(name) {
      return activeArk(ref).delete(ref, String(name));
    },
    $keys() {
      return activeArk(ref).names(ref);
    },
    $methods() {
      return activeArk(ref).methods(ref);
    },
    $statics() {
      return activeArk(ref).statics(ref);
    },
    $inspect(options) {
      return inspectObject(env, ref, options);
    },
    $dump(options) {
      return dumpValue(env, ref, options);
    },
    $invoke(name, ...args) {
      return activeArk(ref).call(ref, String(name), ...args);
    },
    $call(...args) {
      return activeArk(ref).invoke(ref, undefined, ...args);
    },
    $apply(receiver, args = []) {
      return activeArk(ref).invoke(ref, receiver, ...args);
    },
    $new(...args) {
      return activeArk(ref).construct(ref, ...args);
    },
    get $super() {
      if (superProxy === null) {
        superProxy = new Proxy(Object.create(null), {
          get(_, prop) {
            if (typeof prop !== 'string' || prop === 'then' || prop === 'toJSON') {
              return undefined;
            }
            return (...args) => invokeSuper(env, ref, prop, args, state.activeScope);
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
      return activeArk(ref).hook(ref, name, replacement);
    },
    $retain() {
      ref.$retain();
      return proxy;
    },
    $release() {
      return ref.release();
    },
    toString() {
      return `[ArkTS ${meta.$className}]`;
    }
  };

  const proxy = new Proxy(ref, {
    get(targetRef, prop) {
      if (prop === 'then' || prop === 'toJSON') return undefined;
      if (typeof prop !== 'string') {
        if (typeof Symbol.asyncDispose === 'symbol' && prop === Symbol.asyncDispose) {
          return () => ref.release();
        }
        if (prop === Symbol.toStringTag) return 'ArkReference';
        const val = Reflect.get(targetRef, prop, targetRef);
        return typeof val === 'function' ? val.bind(targetRef) : val;
      }
      if (prop === 'toString' ||
          (prop.startsWith('$') && Object.prototype.hasOwnProperty.call(meta, prop))) {
        const val = Reflect.get(meta, prop, meta);
        return typeof val === 'function' ? val.bind(meta) : val;
      }
      return (...args) => activeArk(ref).call(ref, prop, ...args);
    }
  });

  registerWrapper(proxy, ref);
  return proxy;
}

module.exports = { wrapReference };
