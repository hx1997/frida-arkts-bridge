// ArkTS bridge for Frida QuickJS. All NAPI work runs on the owning ArkTS loop.
const napi = Process.getModuleByName('libace_napi.z.so');
const ark = Process.getModuleByName('libark_jsruntime.so');
const uv = Process.getModuleByName('libuv.so');

function api(module, name, result, args) {
  return new NativeFunction(module.getExportByName(name), result, args);
}

const n = (name, result, args) => api(napi, name, result, args);
const openScope = n('napi_open_handle_scope', 'int', ['pointer', 'pointer']);
const closeScope = n('napi_close_handle_scope', 'int', ['pointer', 'pointer']);
const getLoop = n('napi_get_uv_event_loop', 'int', ['pointer', 'pointer']);
const loadModule = n('napi_load_module_with_info', 'int',
  ['pointer', 'pointer', 'pointer', 'pointer']);
const getProperty = n('napi_get_named_property', 'int',
  ['pointer', 'pointer', 'pointer', 'pointer']);
const setProperty = n('napi_set_named_property', 'int',
  ['pointer', 'pointer', 'pointer', 'pointer']);
const hasOwnProperty = n('napi_has_own_property', 'int',
  ['pointer', 'pointer', 'pointer', 'pointer']);
const deleteProperty = n('napi_delete_property', 'int',
  ['pointer', 'pointer', 'pointer', 'pointer']);
const getPropertyNames = n('napi_get_property_names', 'int',
  ['pointer', 'pointer', 'pointer']);
const getAllPropertyNames = n('napi_get_all_property_names', 'int',
  ['pointer', 'pointer', 'int', 'int', 'int', 'pointer']);
const getElement = n('napi_get_element', 'int',
  ['pointer', 'pointer', 'uint', 'pointer']);
const setElement = n('napi_set_element', 'int',
  ['pointer', 'pointer', 'uint', 'pointer']);
const getArrayLength = n('napi_get_array_length', 'int',
  ['pointer', 'pointer', 'pointer']);
const isArray = n('napi_is_array', 'int', ['pointer', 'pointer', 'pointer']);
const createArray = n('napi_create_array_with_length', 'int',
  ['pointer', 'ulong', 'pointer']);
const createObject = n('napi_create_object', 'int', ['pointer', 'pointer']);
const newInstance = n('napi_new_instance', 'int',
  ['pointer', 'pointer', 'ulong', 'pointer', 'pointer']);
const callFunction = n('napi_call_function', 'int',
  ['pointer', 'pointer', 'pointer', 'ulong', 'pointer', 'pointer']);
const typeOf = n('napi_typeof', 'int', ['pointer', 'pointer', 'pointer']);
const createString = n('napi_create_string_utf8', 'int',
  ['pointer', 'pointer', 'ulong', 'pointer']);
const readString = n('napi_get_value_string_utf8', 'int',
  ['pointer', 'pointer', 'pointer', 'ulong', 'pointer']);
const createDouble = n('napi_create_double', 'int', ['pointer', 'double', 'pointer']);
const readDouble = n('napi_get_value_double', 'int', ['pointer', 'pointer', 'pointer']);
const getBoolean = n('napi_get_boolean', 'int', ['pointer', 'bool', 'pointer']);
const readBoolean = n('napi_get_value_bool', 'int', ['pointer', 'pointer', 'pointer']);
const getUndefined = n('napi_get_undefined', 'int', ['pointer', 'pointer']);
const getNull = n('napi_get_null', 'int', ['pointer', 'pointer']);
const createReference = n('napi_create_reference', 'int',
  ['pointer', 'pointer', 'uint', 'pointer']);
const getReferenceValue = n('napi_get_reference_value', 'int',
  ['pointer', 'pointer', 'pointer']);
const deleteReference = n('napi_delete_reference', 'int', ['pointer', 'pointer']);
const createFunction = n('napi_create_function', 'int',
  ['pointer', 'pointer', 'ulong', 'pointer', 'pointer', 'pointer']);
const getCallbackInfo = n('napi_get_cb_info', 'int',
  ['pointer', 'pointer', 'pointer', 'pointer', 'pointer', 'pointer']);
const throwError = n('napi_throw_error', 'int',
  ['pointer', 'pointer', 'pointer']);
const getAndClearException = n('napi_get_and_clear_last_exception', 'int',
  ['pointer', 'pointer']);

const getEnv = api(ark,
  '_ZN5panda6JSNApi6GetEnvEPNS_10ecmascript6EcmaVME',
  'pointer', ['pointer']);
const asyncSize = api(uv, 'uv_handle_size', 'ulong', ['int']);
const asyncInit = api(uv, 'uv_async_init', 'int',
  ['pointer', 'pointer', 'pointer']);
const asyncSend = api(uv, 'uv_async_send', 'int', ['pointer']);
const asyncClose = api(uv, 'uv_close', 'void', ['pointer', 'pointer']);

function exceptionMessage(env) {
  if (env === null) return null;
  try {
    const slot = Memory.alloc(Process.pointerSize);
    if (getAndClearException(env, slot) !== 0) return null;
    const value = slot.readPointer();
    if (value.isNull()) return null;
    const text = fromValue(env, value);
    if (typeof text === 'string') return text;
    if (text === null || text === undefined) return null;
    const described = out(result => getProperty(env, value,
      Memory.allocUtf8String('message'), result), 'exception message');
    return fromValue(env, described);
  } catch (error) {
    return null;
  }
}

function check(status, action) {
  if (status === 0) return;
  const message = status === 10 ? exceptionMessage(activeEnv) : null;
  if (message !== null && typeof message === 'string' && message.length !== 0) {
    throw new Error(`${action}: ${message}`);
  }
  throw new Error(`${action}: status ${status}`);
}

function out(call, action) {
  const slot = Memory.alloc(Process.pointerSize);
  check(call(slot), action);
  return slot.readPointer();
}

function utf8Length(text) {
  let length = 0;
  for (const character of text) {
    const code = character.codePointAt(0);
    length += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return length;
}

const resolvedEngineMethods = new Map();
const VM_GETTER_NAMES = [
  '_ZNK15ArkNativeEngine17GetEcmaVmCriticalEv',
  '_ZNK15ArkNativeEngine9GetEcmaVmEv'
];

// A runtime may export a method, expose it only through the environment
// vtable, or expose a differently named variant across builds. Try the known
// exports first, then fall back to an exact vtable entry, and cache whatever
// wins so dispatch never repeats the search.
function resolveEngineMethod(env, name) {
  const cached = resolvedEngineMethods.get(name);
  if (cached !== undefined) return cached;

  const exported = napi.findExportByName(name);
  if (exported !== null) {
    resolvedEngineMethods.set(name, exported);
    return exported;
  }

  if (env === null || env.isNull()) return null;
  const table = env.readPointer();
  if (table.isNull()) return null;

  const seen = [];
  for (let slot = 0; slot < 256; slot++) {
    const address = table.add(slot * Process.pointerSize).readPointer();
    if (address.isNull()) continue;

    // DebugSymbol reports the nearest preceding symbol, so the address must
    // also be that symbol's own start before it can be trusted.
    const symbol = DebugSymbol.fromAddress(address);
    if (symbol.name === name && symbol.address !== null &&
        symbol.address.equals(address)) {
      resolvedEngineMethods.set(name, address);
      return address;
    }
    if (symbol.name !== null && symbol.name.startsWith('_ZN') &&
        symbol.name.indexOf('ArkNativeEngine') !== -1)
      seen.push(slot + ':' + symbol.name.substring(
        symbol.name.indexOf('ArkNativeEngine') + 15));
  }

  resolvedEngineMethods.set(name, null);
  resolvedEngineMethods.set(name + '#seen', seen);
  return null;
}

function engineMethod(env, names) {
  for (const name of names) {
    const address = resolveEngineMethod(env, name);
    if (address !== null) return address;
  }
  const seen = resolvedEngineMethods.get(names[0] + '#seen') || [];
  throw new Error(`Unsupported Ark runtime: ${names.join(' / ')}` +
    (seen.length === 0 ? '' : `; available: ${seen.slice(0, 8).join(', ')}`));
}

const resolvedVms = new Map();

function vmFromEnv(env) {
  const key = env.toString();
  const cached = resolvedVms.get(key);
  if (cached !== undefined) return cached;

  const address = engineMethod(env, VM_GETTER_NAMES);
  const vm = new NativeFunction(address, 'pointer', ['pointer'])(env);
  if (!getEnv(vm).equals(env)) throw new Error('VM and env disagree');
  resolvedVms.set(key, vm);
  return vm;
}

let activeEnv = null;
let activeVm = null;
let loopHandle = null;
let asyncCallback = null;
let closeCallback = null;
let seedListener = null;
let running = false;
let disposed = false;
const pending = [];
const hooks = new Set();

function run(env, threadId) {
  const vm = vmFromEnv(env);
  if (activeEnv !== null && !activeEnv.equals(env)) {
    throw new Error('More than one ArkTS environment is active');
  }
  activeEnv = env;
  activeVm = vm;

  const scope = out(slot => openScope(env, slot), 'open handle scope');
  running = true;
  try {
    while (pending.length !== 0) {
      const { callback, resolve, reject } = pending.shift();
      try {
        resolve(callback(context(env, vm, threadId)));
      } catch (error) {
        reject(error);
      }
    }
  } finally {
    running = false;
    check(closeScope(env, scope), 'close handle scope');
  }
}

function startLoop(env) {
  const loop = out(slot => getLoop(env, slot), 'get UV loop');
  loopHandle = Memory.alloc(asyncSize(1)); // UV_ASYNC is handle type 1.
  asyncCallback = new NativeCallback(() => run(activeEnv, Process.getCurrentThreadId()),
    'void', ['pointer']);
  check(asyncInit(loop, loopHandle, asyncCallback), 'initialize UV async');
}

function seed() {
  if (seedListener !== null) return;
  seedListener = Interceptor.attach(napi.getExportByName('napi_get_cb_info'), {
    onEnter(args) {
      seedListener.detach();
      seedListener = null;
      const env = args[0];
      startLoop(env);
      run(env, this.threadId);
    }
  });
}

function argumentsArray(env, values) {
  if (values.length === 0) return ptr(0);
  const array = Memory.alloc(values.length * Process.pointerSize);
  values.forEach((value, index) => {
    array.add(index * Process.pointerSize).writePointer(toValue(env, value));
  });
  return array;
}

function toValue(env, value) {
  if (value instanceof ArkReference) return value.value(env);
  if (value instanceof NativePointer) return value;
  if (value === undefined) return out(slot => getUndefined(env, slot), 'undefined');
  if (value === null) return out(slot => getNull(env, slot), 'null');
  if (typeof value === 'boolean') {
    return out(slot => getBoolean(env, value ? 1 : 0, slot), 'boolean');
  }
  if (typeof value === 'number') {
    return out(slot => createDouble(env, value, slot), 'number');
  }
  if (typeof value === 'string') {
    const bytes = Memory.allocUtf8String(value);
    return out(slot => createString(env, bytes, utf8Length(value), slot), 'string');
  }
  if (Array.isArray(value)) {
    const array = out(slot => createArray(env, value.length, slot), 'array');
    value.forEach((item, index) => {
      check(setElement(env, array, index, toValue(env, item)), 'array element');
    });
    return array;
  }
  if (Object.getPrototypeOf(value) === Object.prototype) {
    const object = out(slot => createObject(env, slot), 'object');
    for (const [name, item] of Object.entries(value)) {
      check(setProperty(env, object, Memory.allocUtf8String(name), toValue(env, item)),
        `object property ${name}`);
    }
    return object;
  }
  throw new TypeError('Unsupported ArkTS argument');
}

function fromValue(env, value) {
  const kind = Memory.alloc(4);
  check(typeOf(env, value, kind), 'typeof');
  switch (kind.readS32()) {
    case 0: return undefined;
    case 1: return null;
    case 3: {
      const result = Memory.alloc(8);
      check(readDouble(env, value, result), 'read number');
      return result.readDouble();
    }
    case 4: {
      const length = Memory.alloc(Process.pointerSize);
      check(readString(env, value, ptr(0), 0, length), 'string length');
      const size = length.readU64().toNumber();
      const bytes = Memory.alloc(size + 1);
      check(readString(env, value, bytes, size + 1, length), 'read string');
      return bytes.readUtf8String();
    }
    case 2: {
      const result = Memory.alloc(1);
      check(readBoolean(env, value, result), 'read boolean');
      return result.readU8() !== 0;
    }
    case 6: {
      const array = Memory.alloc(1);
      check(isArray(env, value, array), 'is array');
      if (array.readU8() === 0) return new ArkReference(env, value);
      const count = Memory.alloc(4);
      check(getArrayLength(env, value, count), 'array length');
      const items = [];
      for (let i = 0; i < count.readU32(); i++) {
        items.push(fromValue(env, out(slot => getElement(env, value, i, slot),
          'array element')));
      }
      return items;
    }
    default: return new ArkReference(env, value);
  }
}

class ArkReference {
  constructor(env, value) {
    this.env = env;
    this.ref = out(slot => createReference(env, value, 1, slot), 'retain value');
  }

  value(env) {
    if (!this.env.equals(env) || this.ref === null) {
      throw new Error('Reference belongs to another env or was released');
    }
    return out(slot => getReferenceValue(env, this.ref, slot), 'get reference');
  }

  release() {
    const ref = this.ref;
    if (ref === null) return;
    this.ref = null;
    return Ark.perform(() => check(deleteReference(this.env, ref), 'release value'));
  }
}

function context(env, vm, threadId) {
  function property(object, name) {
    const key = Memory.allocUtf8String(name);
    return out(slot => getProperty(env, toValue(env, object), key, slot),
      `get property ${name}`);
  }

  return {
    env, vm, threadId,

    module(moduleInfo, path) {
      const namespace = out(slot => loadModule(env,
        Memory.allocUtf8String(path), Memory.allocUtf8String(moduleInfo), slot),
      `load module ${path}`);
      return new ArkReference(env, namespace);
    },

    use(moduleInfo, path, name) {
      const namespace = out(slot => loadModule(env,
        Memory.allocUtf8String(path), Memory.allocUtf8String(moduleInfo), slot),
      `load module ${path}`);
      return name === undefined ? new ArkReference(env, namespace) :
        new ArkReference(env, property(namespace, name));
    },

    property(object, name) {
      return fromValue(env, property(object, name));
    },

    names(object) {
      // Module namespaces expose their exports only through the enumerable
      // property API; napi_get_all_property_names reports none of them.
      const value = toValue(env, object);
      const slot = Memory.alloc(Process.pointerSize);
      let names = null;
      if (getPropertyNames(env, value, slot) === 0) names = slot.readPointer();
      if (names === null || names.isNull()) {
        names = out(s => getAllPropertyNames(env, value, 0, 0, 1, s),
          'get property names');
      }
      const length = Memory.alloc(4);
      check(getArrayLength(env, names, length), 'property name count');
      const result = [];
      for (let i = 0; i < length.readU32(); i++) {
        const name = out(slot => getElement(env, names, i, slot), 'property name');
        const text = fromValue(env, name);
        if (typeof text === 'string') result.push(text);
      }
      return result;
    },

    methods(type) {
      const prototype = property(type, 'prototype');
      const names = out(slot => getAllPropertyNames(env,
        prototype, 0, 0, 1, slot), 'get method names');
      const length = Memory.alloc(4);
      check(getArrayLength(env, names, length), 'method name count');
      const methods = [];
      for (let i = 0; i < length.readU32(); i++) {
        const name = fromValue(env,
          out(slot => getElement(env, names, i, slot), 'method name'));
        if (name === 'constructor') continue;
        const method = property(prototype, name);
        const kind = Memory.alloc(4);
        check(typeOf(env, method, kind), 'method type');
        if (kind.readS32() === 7) methods.push(name);
      }
      return [...new Set(methods)];
    },

    construct(type, ...args) {
      const values = argumentsArray(env, args);
      const result = out(slot => newInstance(env, toValue(env, type),
        args.length, values, slot), 'construct');
      return fromValue(env, result);
    },

    call(receiver, name, ...args) {
      const method = property(receiver, name);
      const values = argumentsArray(env, args);
      const result = out(slot => callFunction(env, toValue(env, receiver),
        method, args.length, values, slot), `call ${name}`);
      return fromValue(env, result);
    },

    set(receiver, name, value) {
      const key = Memory.allocUtf8String(name);
      check(setProperty(env, toValue(env, receiver), key, toValue(env, value)),
        `set property ${name}`);
    },

    hasOwn(receiver, name) {
      // napi_has_own_property reports inherited members on this runtime
      // (Object.prototype.toString counts as own), so it cannot separate an
      // instance property from a prototype method. Enumerate the own
      // enumerable names instead, which is what a hook shadows.
      const value = toValue(env, receiver);
      const list = out(slot => getPropertyNames(env, value, slot), 'own names');
      const length = Memory.alloc(4);
      check(getArrayLength(env, list, length), 'own name count');
      for (let i = 0; i < length.readU32(); i++) {
        const entry = out(slot => getElement(env, list, i, slot), 'own name');
        if (fromValue(env, entry) === name) return true;
      }
      return false;
    },

    delete(receiver, name) {
      const result = Memory.alloc(1);
      check(deleteProperty(env, toValue(env, receiver), toValue(env, name), result),
        `delete property ${name}`);
      return result.readU8() !== 0;
    },

    hook(receiver, name, replacement) {
      const target = new ArkReference(env, toValue(env, receiver));
      const original = new ArkReference(env, property(receiver, name));
      const wasOwn = this.hasOwn(receiver, name);
      const key = Memory.allocUtf8String(name);

      const callback = new NativeCallback((callEnv, info) => {
        try {
          const count = Memory.alloc(Process.pointerSize);
          count.writeU64(0);
          check(getCallbackInfo(callEnv, info, count, ptr(0), ptr(0), ptr(0)),
            'argument count');

          const length = count.readU64().toNumber();
          const argv = Memory.alloc(Math.max(length, 1) * Process.pointerSize);
          const thisArg = Memory.alloc(Process.pointerSize);
          count.writeU64(length);
          check(getCallbackInfo(callEnv, info, count, argv, thisArg, ptr(0)),
            'callback arguments');

          const rawArgs = [];
          for (let i = 0; i < length; i++) {
            rawArgs.push(argv.add(i * Process.pointerSize).readPointer());
          }
          const args = rawArgs.map(value => fromValue(callEnv, value));
          const self = thisArg.readPointer();
          const callOriginal = (...newArgs) => {
            const actual = newArgs.length === 0 ? rawArgs : newArgs;
            const values = argumentsArray(callEnv, actual);
            const result = out(slot => callFunction(callEnv, self,
              original.value(callEnv), actual.length, values, slot),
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
          throwError(callEnv, ptr(0),
            Memory.allocUtf8String(String(error.message || error)));
          return ptr(0);
        }
      }, 'pointer', ['pointer', 'pointer']);

      const functionValue = out(slot => createFunction(env, key, utf8Length(name),
        callback, ptr(0), slot), `create hook ${name}`);
      check(setProperty(env, target.value(env), key, functionValue),
        `hook ${name}`);

      const hook = {
        restore() {
          return Ark.perform(ark => {
            if (wasOwn) ark.set(target, name, original);
            else ark.delete(target, name);
          })
            .then(() => Promise.all([target.release(), original.release()]))
            .then(() => hooks.delete(hook));
        },
        callback
      };
      hooks.add(hook);
      return hook;
    }
  };
}

globalThis.Ark = {
  perform(callback) {
    return new Promise((resolve, reject) => {
      if (disposed) {
        reject(new Error('Ark bridge has been disposed'));
        return;
      }
      pending.push({ callback, resolve, reject });
      if (loopHandle === null) seed();
      else if (!running) check(asyncSend(loopHandle), 'schedule ArkTS work');
    });
  },

  Reference: ArkReference,

  dispose() {
    return new Promise((resolve, reject) => {
      Ark.perform(() => {
        if (hooks.size !== 0) throw new Error('Restore hooks before disposing');
        disposed = true;
        closeCallback = new NativeCallback(() => {
          loopHandle = null;
          asyncCallback = null;
          closeCallback = null;
          resolve();
        }, 'void', ['pointer']);
        asyncClose(loopHandle, closeCallback);
      }).catch(reject);
    });
  }
};
