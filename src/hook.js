'use strict';

const state = require('./state');
const { bindings, utf8Length } = require('./native');
const { check, out } = require('./errors');
const { HandleScope } = require('./handles');
const { argumentsArray, toValue, fromValue, unwrapHandle, ArkReference } = require('./values');
const { functionLayout, snapshotWords, restoreWords } = require('./layout');
const { cloneFunction, nativeMethod } = require('./clone');
const { snapshot } = require('./memory');

const originals = new Set();
const calls = new Set();
const CONSTRUCTOR_KINDS = new Set([0, 7, 8, 9, 10, 11]);
const DERIVED_CONSTRUCTOR = 11;

function releaseCall(call, native = true) {
  calls.delete(call);
  for (const reference of call.refs) {
    const ref = reference.ref;
    reference.ref = null;
    reference._released = true;
    if (native && ref !== null) check(bindings.deleteReference(reference.env, ref), 'release async hook context');
  }
}

function disposeCalls(native = true) {
  for (const call of calls) releaseCall(call, native);
}

function install(env, vm, receiver, name, replacement) {
  const property = (object, key) => out(slot => bindings.getProperty(env,
    toValue(env, object), Memory.allocUtf8String(key), slot), 'get property ' + key);
  const originalValue = property(receiver, name);
  const type = Memory.alloc(4);
  check(bindings.typeOf(env, originalValue, type), 'hook target type');
  if (type.readS32() !== 7) throw new TypeError('Hook target must be a function');
  const constructor = bindings.isConstructor(originalValue, vm);
  const key = Memory.allocUtf8String(name);
  const layout = functionLayout(toValue(env, originalValue));
  // This adapter uses ECMAObject's hash slot before properties/elements.
  if (layout.methodOffset !== 4 * Process.pointerSize) {
    throw new Error('Unsupported function header layout');
  }
  const equal = Memory.alloc(1);
  for (const existing of originals) {
    check(bindings.strictEquals(env, originalValue, existing.value(env), equal), 'compare hook targets');
    if (equal.readU8() !== 0) throw new Error(name + ' is already hooked');
  }
  // Allocate a correctly sized clone before changing any application state.
  const cloneValue = cloneFunction(vm, originalValue, layout.copySize);
  const methodIndex = layout.methodOffset / Process.pointerSize;
  let constructorKind = null;
  let constructorMethod = null;
  if (constructor) {
    const fields = snapshot(cloneValue.readPointer(), layout.copySize);
    const method = snapshot(fields.add(layout.methodOffset).readPointer(), 56);
    // Method::ExtraLiteralInfo stores FunctionKind in bits 8..11.
    constructorKind = (method.add(48).readU32() >>> 8) & 15;
    if (!CONSTRUCTOR_KINDS.has(constructorKind)) {
      throw new Error('Unsupported constructor method kind');
    }
    constructorMethod = nativeMethod(vm, constructorKind);
  }
  const original = new ArkReference(env, originalValue, false);
  const clone = new ArkReference(env, cloneValue, false);
  const callback = new NativeCallback((callEnv, info) => {
    let asyncCall = null;
    const hookScope = new HandleScope();
    const prevScope = state.activeScope;
    state.activeScope = hookScope;
    let isAsyncResult = false;
    try {
      const count = Memory.alloc(Process.pointerSize);
      count.writeU64(0);
      check(bindings.getCallbackInfo(callEnv, info, count, ptr(0), ptr(0), ptr(0)),
        'argument count');

      const length = count.readU64().toNumber();
      const argv = Memory.alloc(Math.max(length, 1) * Process.pointerSize);
      const thisArg = Memory.alloc(Process.pointerSize);
      count.writeU64(length);
      check(bindings.getCallbackInfo(callEnv, info, count, argv, thisArg, ptr(0)),
        'callback arguments');

      const rawArgs = [];
      for (let i = 0; i < length; i++) {
        rawArgs.push(argv.add(i * Process.pointerSize).readPointer());
      }
      const args = rawArgs.map(value => fromValue(callEnv, value, hookScope));
      const originalArgs = args.slice();
      const self = thisArg.readPointer();
      let newTarget = ptr(0);
      if (constructor) {
        // JsiRuntimeCallInfo stores thread/count followed by function,
        // new.target and this. The public helper filters by instanceof,
        // which misses derived constructors whose this is uninitialised.
        if (info.add(8).readU32() !== length + 3) {
          throw new Error('Unsupported constructor callback layout');
        }
        const candidate = info.add(24);
        const kind = Memory.alloc(4);
        check(bindings.typeOf(callEnv, candidate, kind), 'new target type');
        if (kind.readS32() !== 0) newTarget = candidate;
      }
      let constructed;
      // The clone holds the original state under a separate object, so
      // calling it never disturbs the object that is being called.
      const invokeOriginal = (...newArgs) => {
        let actual = newArgs;
        if (actual.length === 0) actual = asyncCall === null ? rawArgs : originalArgs;
        const thisValue = asyncCall === null ? self : toValue(callEnv, asyncCall.receiver);
        const functionValue = asyncCall === null ? clone.value(callEnv) : asyncCall.clone.value(callEnv);
        let targetValue = newTarget;
        if (asyncCall !== null) {
          targetValue = asyncCall.newTarget === null ? ptr(0) : asyncCall.newTarget.value(callEnv);
        }
        const values = actual.length === 0
          ? Memory.alloc(Process.pointerSize)
          : argumentsArray(callEnv, actual);
        let result;
        if (targetValue.isNull()) {
          result = out(slot => bindings.callFunction(callEnv, thisValue,
            functionValue, actual.length, values, slot), 'call original');
        } else {
          const global = out(slot => bindings.getGlobal(callEnv, slot), 'global');
          const reflect = property(global, 'Reflect');
          const construct = property(reflect, 'construct');
          const args = out(slot => bindings.createArray(callEnv, actual.length, slot), 'constructor args');
          actual.forEach((value, index) => {
            check(bindings.setElement(callEnv, args, index, toValue(callEnv, value)), 'constructor argument');
          });
          result = out(slot => bindings.callFunction(callEnv, reflect, construct, 3,
            argumentsArray(callEnv, [functionValue, args, targetValue]), slot), 'construct original');
        }
        const value = fromValue(callEnv, result, hookScope);
        if (!newTarget.isNull()) constructed = value;
        return value;
      };

      const callOriginal = (...newArgs) => {
        if (asyncCall === null) return invokeOriginal(...newArgs);
        return state.perform(() => invokeOriginal(...newArgs));
      };

      const result = replacement({
        env: callEnv,
        receiver: self,
        newTarget: newTarget.isNull() ? null : newTarget,
        args,
        callOriginal
      });
      if (!newTarget.isNull() && constructorKind === DERIVED_CONSTRUCTOR && result === undefined) {
        if (constructed === undefined) {
          throw new TypeError('Derived constructor hook must construct or return an object');
        }
        return toValue(callEnv, constructed);
      }
      if (result instanceof Promise) {
        isAsyncResult = true;
        const savedClone = new ArkReference(callEnv, clone.value(callEnv), false);
        const savedTarget = newTarget.isNull() ? null : new ArkReference(callEnv, newTarget, false);
        const receiver = newTarget.isNull() ? fromValue(callEnv, self, null) : undefined;
        const refs = [savedClone];
        if (savedTarget !== null) refs.push(savedTarget);
        const rawReceiver = unwrapHandle(receiver);
        if (rawReceiver instanceof ArkReference) refs.push(rawReceiver);
        asyncCall = { clone: savedClone, newTarget: savedTarget, receiver, refs };
        calls.add(asyncCall);
        const finish = () => {
          state.perform(() => releaseCall(asyncCall))
            .then(() => hookScope.disposeAsync())
            .catch(error => {
              if (!state.disposed) console.error(error);
            });
        };
        Promise.prototype.then.call(result, finish, finish);
      } else {
        hookScope.escape(result);
      }
      return toValue(callEnv, result);
    } catch (error) {
      if (asyncCall !== null) releaseCall(asyncCall);
      console.error(`ArkTS hook ${name}:`, error.stack || error);
      bindings.throwError(callEnv, ptr(0),
        Memory.allocUtf8String(String(error.message || error)));
      return ptr(0);
    } finally {
      state.activeScope = prevScope;
      if (!isAsyncResult) hookScope.disposeSync(callEnv);
    }
  }, 'pointer', ['pointer', 'pointer']);

  const createWrapper = callback => out(slot => constructor
    ? bindings.defineClass(env, key, utf8Length(name), callback, ptr(0), 0, ptr(0), slot)
    : bindings.createFunction(env, key, utf8Length(name), callback, ptr(0), slot),
  'create hook wrapper');
  const functionValue = createWrapper(callback);
  const wrapper = new ArkReference(env, functionValue, false);
  layout.object = original.value(env).readPointer();
  const originalWords = snapshotWords(layout.object, layout.copySize);

  // Preserve the object's HClass, properties and complete allocation shape.
  // Only callback data, dispatch fields and native context change.
  const wrapperWords = snapshotWords(functionValue.readPointer(), layout.copySize);
  const words = originalWords.slice();
  const hashIndex = methodIndex - 3;
  words[hashIndex] = wrapperWords[hashIndex];
  words[methodIndex] = wrapperWords[methodIndex];
  words[methodIndex + 1] = wrapperWords[methodIndex + 1];
  words[methodIndex + 2] = wrapperWords[methodIndex + 2].and(ptr('0xffffffff00000000'))
    .or(originalWords[methodIndex + 2].and(ptr('0xffffffff')));
  words[methodIndex + 4] = wrapperWords[methodIndex + 4];
  if (constructor) words[methodIndex] = constructorMethod;
  restoreWords(layout.object, words);
  originals.add(original);

  let restoring;
  const handle = {
    restore() {
      if (restoring !== undefined) return restoring;
      restoring = state.perform(() => {
        const object = original.value(env).readPointer();
        restoreWords(object, snapshotWords(clone.value(env).readPointer(), layout.copySize));
        originals.delete(original);
      })
        .then(() => Promise.all([original.release(), clone.release(), wrapper.release()]))
        .then(() => state.hooks.delete(handle));
      return restoring;
    },
    callback
  };
  state.hooks.add(handle);
  return handle;
}

module.exports = { install, disposeCalls };
