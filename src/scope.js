'use strict';

const state = require('./state');
const { bindings, utf8Length } = require('./native');
const { check, out } = require('./errors');
const {
  argumentsArray, toValue, fromValue, ArkReference
} = require('./values');
const { functionLayout, snapshotWords, restoreWords, copyWords } = require('./layout');
const deopt = require('./deopt');
const enumerate = require('./enumerate');
const backtrace = require('./backtrace');

// Everything in this module runs on the ArkTS thread inside a handle scope.
// The returned object is the `ark` scope handed to Ark.perform callbacks.
function context(env, vm, threadId) {
  function property(object, name) {
    const key = Memory.allocUtf8String(name);
    return out(slot => bindings.getProperty(env, toValue(env, object), key, slot),
      `get property ${name}`);
  }

  function valueKind(value) {
    const kind = Memory.alloc(4);
    check(bindings.typeOf(env, value, kind), 'property value type');
    return kind.readS32();
  }

  function callableNames(value, statics) {
    if (statics && valueKind(value) !== 7) {
      throw new TypeError('statics expects a constructor');
    }
    let holder = !statics && valueKind(value) === 7
      ? property(value, 'prototype')
      : value;

    // These functions belong to the target ArkTS realm.
    const global = out(slot => bindings.getGlobal(env, slot), 'get global object');
    const object = property(global, 'Object');
    const root = property(object, 'prototype');
    const parentOf = property(object, 'getPrototypeOf');
    const ownNames = property(object, 'getOwnPropertyNames');
    const descriptorOf = property(object, 'getOwnPropertyDescriptor');
    const invoke = (fn, ...args) => out(slot => bindings.callFunction(env, object, fn,
      args.length, argumentsArray(env, args), slot), 'inspect properties');

    const same = Memory.alloc(1);
    const length = Memory.alloc(4);
    const seen = new Set(['constructor']);
    const methods = [];
    while (valueKind(holder) !== 1) {
      check(bindings.strictEquals(env, holder, root, same), 'compare prototype');
      if (same.readU8() !== 0) break;
      const names = invoke(ownNames, holder);
      check(bindings.getArrayLength(env, names, length), 'method name count');
      for (let i = 0; i < length.readU32(); i++) {
        const key = out(slot => bindings.getElement(env, names, i, slot), 'method name');
        const name = fromValue(env, key);
        if (seen.has(name)) continue;
        seen.add(name);
        const descriptor = invoke(descriptorOf, holder, key);
        if (valueKind(property(descriptor, 'value')) === 7) methods.push(name);
      }
      if (statics) break;
      holder = invoke(parentOf, holder);
    }
    return methods;
  }

  const hookedObjects = new Set();

  function load(path, moduleInfo) {
    return out(slot => bindings.loadModule(env,
      Memory.allocUtf8String(path), Memory.allocUtf8String(moduleInfo), slot),
    `load module ${path}`);
  }

  function hook(receiver, name, replacement) {
    const originalValue = property(receiver, name);
    const wasOwn = hasOwn(receiver, name);
    const key = Memory.allocUtf8String(name);
    const layout = functionLayout(toValue(env, originalValue));
    if (hookedObjects.has(layout.object.toString())) {
      throw new Error(`${name} is already hooked`);
    }
    const target = new ArkReference(env, toValue(env, receiver));
    const original = new ArkReference(env, originalValue);
    hookedObjects.add(layout.object.toString());
    const originalWords = snapshotWords(layout.object, layout.copySize);

    const callback = new NativeCallback((callEnv, info) => {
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
        const args = rawArgs.map(value => fromValue(callEnv, value));
        const self = thisArg.readPointer();
        // The clone holds the original state under a separate object, so
        // calling it never disturbs the object that is being called.
        const callOriginal = (...newArgs) => {
          const actual = newArgs.length === 0 ? rawArgs : newArgs;
          const values = actual.length === 0
            ? Memory.alloc(Process.pointerSize)
            : argumentsArray(callEnv, actual);
          const result = out(slot => bindings.callFunction(callEnv, self,
            clone.value(callEnv), actual.length, values, slot),
          `call original ${name}`);
          return fromValue(callEnv, result);
        };

        return toValue(callEnv, replacement({
          env: callEnv,
          receiver: self,
          args,
          callOriginal
        }));
      } catch (error) {
        console.error(`ArkTS hook ${name}:`, error.stack || error);
        bindings.throwError(callEnv, ptr(0),
          Memory.allocUtf8String(String(error.message || error)));
        return ptr(0);
      }
    }, 'pointer', ['pointer', 'pointer']);

    const functionValue = out(slot => bindings.createFunction(env, key, utf8Length(name),
      callback, ptr(0), slot), `create hook ${name}`);
    // Own methods preserve their descriptor and function identity.
    if (!wasOwn) {
      check(bindings.setProperty(env, target.value(env), key, functionValue),
        `hook ${name}`);
    }

    const cloneCallback = new NativeCallback((callEnv, info) => ptr(0),
      'pointer', ['pointer', 'pointer']);
    const cloneValue = out(slot => bindings.createFunction(env, key, utf8Length(name),
      cloneCallback, ptr(0), slot), `create ${name} clone`);
    restoreWords(toValue(env, cloneValue).readPointer(), originalWords);
    const clone = new ArkReference(env, cloneValue);

    copyWords(layout.object, toValue(env, functionValue).readPointer(), layout.copySize);

    const handle = {
      restore() {
        return state.perform(ark => {
          restoreWords(layout.object, originalWords);
          hookedObjects.delete(layout.object.toString());
          if (!wasOwn) ark.delete(target, name);
        })
          .then(() => Promise.all([target.release(), original.release(),
            clone.release()]))
          .then(() => state.hooks.delete(handle));
      },
      callback
    };
    state.hooks.add(handle);
    return handle;
  }

  function hasOwn(receiver, name) {
    // napi_has_own_property reports inherited members on this runtime
    // (Object.prototype.toString counts as own), so it cannot separate an
    // instance property from a prototype method. Enumerate the own
    // enumerable names instead, which is what a hook shadows.
    const value = toValue(env, receiver);
    const list = out(slot => bindings.getPropertyNames(env, value, slot), 'own names');
    const length = Memory.alloc(4);
    check(bindings.getArrayLength(env, list, length), 'own name count');
    for (let i = 0; i < length.readU32(); i++) {
      const entry = out(slot => bindings.getElement(env, list, i, slot), 'own name');
      if (fromValue(env, entry) === name) return true;
    }
    return false;
  }

  // First argument may be just a module name; the current bundle name is
  // prepended. A name that already contains a slash is used verbatim.
  let cachedBundleName = null;
  function bundleName() {
    if (cachedBundleName === null) cachedBundleName = enumerate.currentBundleName(vm);
    return cachedBundleName;
  }

  function moduleInfoOf(value) {
    const text = String(value);
    return text.indexOf('/') === -1 ? `${bundleName()}/${text}` : text;
  }

  const ark = {
    env,
    vm,
    threadId,

    bundleName() {
      return bundleName();
    },

    moduleName() {
      return enumerate.currentModuleName(vm);
    },

    // Module names of every pandafile the runtime has loaded, plus the module
    // that is currently executing.
    modules() {
      return enumerate.modules(vm);
    },

    // Record names of one module (defaults to the current one). Returned
    // strings are already normalized OhmUrl paths accepted by `module`.
    records(moduleName) {
      return enumerate.records(vm, moduleName);
    },

    module(moduleInfo, path) {
      return new ArkReference(env, load(path, moduleInfoOf(moduleInfo)));
    },

    // use(namespace, name) mirrors Java.use after a module has been loaded;
    // use(moduleInfo, path, name) is the short form.
    use(first, second, third) {
      if (first instanceof ArkReference) {
        return new ArkReference(env, property(toValue(env, first), second));
      }
      const namespace = load(second, moduleInfoOf(first));
      return third === undefined ? new ArkReference(env, namespace) :
        new ArkReference(env, property(namespace, third));
    },

    property(object, name) {
      return fromValue(env, property(object, name));
    },

    cast(value) {
      return value instanceof ArkReference ? value :
        new ArkReference(env, toValue(env, value));
    },

    backtrace(options) {
      const mode = typeof options === 'string' ? options :
        (options && options.mode !== undefined ? options.mode : 'raw');
      if (mode !== 'raw' && mode !== 'symbols') {
        throw new TypeError("ark.backtrace expects mode 'raw' or 'symbols'");
      }
      return mode === 'raw' ? backtrace.raw(env) : backtrace.symbols(env);
    },

    retain(value) {
      return value instanceof ArkReference ? value :
        new ArkReference(env, toValue(env, value));
    },

    names(object) {
      // Module namespaces expose their exports only through the enumerable
      // property API; napi_get_all_property_names reports none of them.
      const value = toValue(env, object);
      const slot = Memory.alloc(Process.pointerSize);
      let names = null;
      if (bindings.getPropertyNames(env, value, slot) === 0) names = slot.readPointer();
      if (names === null || names.isNull()) {
        names = out(s => bindings.getAllPropertyNames(env, value, 0, 0, 1, s),
          'get property names');
      }
      const length = Memory.alloc(4);
      check(bindings.getArrayLength(env, names, length), 'property name count');
      const result = [];
      for (let i = 0; i < length.readU32(); i++) {
        const name = out(slot => bindings.getElement(env, names, i, slot), 'property name');
        const text = fromValue(env, name);
        if (typeof text === 'string') result.push(text);
      }
      return result;
    },

    methods(object) {
      return callableNames(toValue(env, object), false);
    },

    statics(type) {
      return callableNames(toValue(env, type), true);
    },

    construct(type, ...args) {
      const values = argumentsArray(env, args);
      const result = out(slot => bindings.newInstance(env, toValue(env, type),
        args.length, values, slot), 'construct');
      return fromValue(env, result);
    },

    call(receiver, name, ...args) {
      const method = property(receiver, name);
      const values = argumentsArray(env, args);
      const result = out(slot => bindings.callFunction(env, toValue(env, receiver),
        method, args.length, values, slot), `call ${name}`);
      return fromValue(env, result);
    },

    invoke(fn, receiver, ...args) {
      const values = argumentsArray(env, args);
      const result = out(slot => bindings.callFunction(env, toValue(env, receiver),
        toValue(env, fn), args.length, values, slot), 'invoke function');
      return fromValue(env, result);
    },

    // Clear the method AOT flag and hand the entry back to the interpreter
    // bridge the runtime keeps for exactly this transition.
    deopt(fn) {
      const layout = functionLayout(toValue(env, fn));
      return deopt.deopt(layout);
    },

    set(receiver, name, value) {
      const key = Memory.allocUtf8String(name);
      check(bindings.setProperty(env, toValue(env, receiver), key, toValue(env, value)),
        `set property ${name}`);
    },

    hasOwn,

    delete(receiver, name) {
      const result = Memory.alloc(1);
      check(bindings.deleteProperty(env, toValue(env, receiver), toValue(env, name),
        result), `delete property ${name}`);
      return result.readU8() !== 0;
    },

    hook
  };

  return ark;
}

module.exports = context;