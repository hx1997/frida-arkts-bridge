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
  isWrapped,
  unwrapHandle,
  trackInScope,
  ArkReference
} = require('./values');
const { functionLayout } = require('./layout');
const deopt = require('./deopt');
const hooks = require('./hook');
const enumerate = require('./enumerate');
const backtrace = require('./backtrace');
const callbacks = require('./callbacks');
const { chooseByClassName, chooseByConstructor } = require('./choose');
const { inspectObject, dumpValue } = require('./inspect');
const { wrapReference } = require('./wrap');

// Everything in this module runs on the ArkTS thread inside a handle scope.
// The returned object is the `ark` scope handed to Ark.perform callbacks.
function context(env, vm, threadId, handleScope = null) {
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
        const name = fromValue(env, key, state.activeScope || handleScope);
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

  function isSystemSpecifier(spec) {
    return /^@(?:ohos|system|arkts|kit)[.:]/.test(spec);
  }

  function defaultModuleInfo(spec) {
    if (isSystemSpecifier(spec)) return null;
    if (!spec.startsWith('@')) {
      const slash = spec.indexOf('/');
      if (slash > 0) {
        const head = spec.slice(0, slash);
        try {
          if (enumerate.modules(vm).includes(head)) return moduleInfoOf(head);
        } catch (_) {
          // Fall back to the active module below.
        }
      }
    }
    return moduleInfoOf(enumerate.currentModuleName(vm));
  }

  function load(path, moduleInfo) {
    if (path === undefined || path === null || String(path).length === 0) {
      throw new TypeError('ark.load requires a module path');
    }
    const spec = String(path);
    let infoText;
    if (moduleInfo === undefined) {
      infoText = defaultModuleInfo(spec);
    } else if (moduleInfo === null || moduleInfo === '') {
      infoText = null;
    } else {
      infoText = moduleInfoOf(moduleInfo);
    }
    const infoPtr = infoText === null ? ptr(0) : Memory.allocUtf8String(infoText);
    return out(slot => bindings.loadModule(env,
      Memory.allocUtf8String(spec), infoPtr, slot),
    `load module ${spec}`);
  }

  function hook(receiver, name, replacement) {
    return hooks.install(env, vm, receiver, name, replacement);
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
      if (fromValue(env, entry, state.activeScope || handleScope) === name) return true;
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

  function refOf(raw) {
    return wrapReference(trackInScope(new ArkReference(env, raw), state.activeScope || handleScope));
  }

  const ark = {
    env,
    vm,
    threadId,
    _scope: handleScope,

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
    // strings are already normalized OhmUrl paths accepted by `load`.
    records(moduleName) {
      return enumerate.records(vm, moduleName);
    },

    // Load a module specifier via napi_load_module_with_info and return its
    // namespace. `path` can be a system API (`@ohos.deviceInfo`), an app
    // record (`entry/src/main/ets/pages/Model`), a HAR/HSP package name, or a
    // native `.so` module. `moduleInfo` is optional (`bundleName/moduleName`
    // or just `moduleName`): omitted uses NULL for system APIs and infers the
    // hosting HAP/HSP module for app specifiers.
    load(path, moduleInfo) {
      return refOf(load(path, moduleInfo));
    },

    global() {
      return refOf(out(slot => bindings.getGlobal(env, slot), 'get global object'));
    },

    getContext() {
      const global = out(slot => bindings.getGlobal(env, slot), 'get global object');
      const fn = property(global, 'getContext');
      if (valueKind(fn) !== 7) return null;
      const result = out(slot => bindings.callFunction(env, global, fn, 0, ptr(0), slot),
        'getContext');
      return fromValue(env, result, state.activeScope || handleScope);
    },

    apiVersion() {
      const info = load('@ohos.deviceInfo');
      return fromValue(env, property(info, 'sdkApiVersion'), state.activeScope || handleScope);
    },

    osVersion() {
      const info = load('@ohos.deviceInfo');
      return fromValue(env, property(info, 'osFullName'), state.activeScope || handleScope);
    },

    // use(namespace, name) extracts an export from a loaded namespace;
    // use(path, name, [moduleInfo]) loads the module and extracts the export
    // (omit `name` to return the namespace itself).
    use(target, name, moduleInfo) {
      const unwrapped = unwrapHandle(target);
      if (unwrapped instanceof ArkReference) {
        return refOf(property(toValue(env, unwrapped), name));
      }
      const namespace = load(target, moduleInfo);
      return name === undefined ? refOf(namespace) :
        refOf(property(namespace, name));
    },

    property(object, name) {
      return fromValue(env, property(object, name), state.activeScope || handleScope);
    },

    cast(value) {
      if (isWrapped(value)) return value;
      const unwrapped = unwrapHandle(value);
      return unwrapped instanceof ArkReference ? wrapReference(unwrapped) :
        refOf(toValue(env, value));
    },

    backtrace(options) {
      const mode = typeof options === 'string' ? options :
        (options && options.mode !== undefined ? options.mode : 'raw');
      if (mode !== 'raw' && mode !== 'symbols') {
        throw new TypeError("ark.backtrace expects mode 'raw' or 'symbols'");
      }
      return mode === 'raw' ? backtrace.raw(env) : backtrace.symbols(env);
    },

    // Exempt an ArkReference, callback, proxy, or wrapped object from the
    // current HandleScope so it remains valid after Ark.perform completes.
    retain(value) {
      const unwrapped = unwrapHandle(value);
      if (unwrapped !== null && typeof unwrapped === 'object' &&
          typeof unwrapped.$retain === 'function') {
        unwrapped.$retain();
        return value;
      }
      return wrapReference(new ArkReference(env, toValue(env, value)));
    },

    wrap(value) {
      if (isWrapped(value)) return value;
      const unwrapped = unwrapHandle(value);
      return unwrapped instanceof ArkReference ? wrapReference(unwrapped) :
        refOf(toValue(env, value));
    },

    unwrap(value) {
      return unwrapHandle(value);
    },

    inspect(object, options) {
      return inspectObject(env, object, options);
    },

    dump(object, options) {
      return dumpValue(env, object, options);
    },

    readBytes(object, offset, length) {
      return readBytes(env, object, offset, length);
    },

    writeBytes(object, data, offset) {
      return writeBytes(env, object, data, offset);
    },

    callback(fn, name) {
      return callbacks.createCallback(env, fn, name, state.activeScope || handleScope);
    },

    createProxy(spec) {
      return callbacks.createProxy(env, spec, state.activeScope || handleScope);
    },

    choose(first, second, third) {
      if (typeof first !== 'string' || first.length === 0) {
        throw new TypeError('ark.choose expects a class name or (path, name) strings');
      }
      if (typeof second === 'string') {
        if (second.length === 0) {
          throw new TypeError('ark.choose export name must be a non-empty string');
        }
        const callbacks = third;
        if (callbacks === null || callbacks === undefined ||
            typeof callbacks !== 'object' || typeof callbacks.onMatch !== 'function') {
          throw new TypeError('ark.choose expects a callbacks object with onMatch');
        }
        const namespace = load(first, callbacks.moduleInfo);
        const ctorVal = property(namespace, second);
        return chooseByConstructor(env, vm, ctorVal, callbacks,
          state.activeScope || handleScope);
      }
      return chooseByClassName(env, vm, first, second,
        state.activeScope || handleScope);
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
        const text = fromValue(env, name, state.activeScope || handleScope);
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
      return fromValue(env, result, state.activeScope || handleScope);
    },

    call(receiver, name, ...args) {
      const method = property(receiver, name);
      const values = argumentsArray(env, args);
      const result = out(slot => bindings.callFunction(env, toValue(env, receiver),
        method, args.length, values, slot), `call ${name}`);
      return fromValue(env, result, state.activeScope || handleScope);
    },

    invoke(fn, receiver, ...args) {
      const values = argumentsArray(env, args);
      const result = out(slot => bindings.callFunction(env, toValue(env, receiver),
        toValue(env, fn), args.length, values, slot), 'invoke function');
      return fromValue(env, result, state.activeScope || handleScope);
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
