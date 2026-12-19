// ArkTS bridge for Frida QuickJS. All NAPI work runs on the owning ArkTS loop.
// Frida's module list can miss libraries that the process loaded, and the
// loader reports some of them under an unexpected name, so fall back to the
// system library directories before giving up.
function findModule(name) {
  try {
    return Process.getModuleByName(name);
  } catch (error) {
    const listed = Process.enumerateModules()
      .find(candidate => candidate.name === name || candidate.path.indexOf('/' + name) !== -1);
    if (listed !== undefined) return listed;
    for (const directory of ['/system/lib64/platformsdk/', '/system/lib64/']) {
      try {
        return Module.load(directory + name);
      } catch (ignored) {
        // Try the next location.
      }
    }
    throw error;
  }
}

const napi = findModule('libace_napi.z.so');
const ark = findModule('libark_jsruntime.so');
const uv = findModule('libuv.so');

function api(module, name, result, args) {
  return new NativeFunction(module.getExportByName(name), result, args);
}

const n = (name, result, args) => api(napi, name, result, args);
const openScope = n('napi_open_handle_scope', 'int', ['pointer', 'pointer']);
const closeScope = n('napi_close_handle_scope', 'int', ['pointer', 'pointer']);
const getGlobal = n('napi_get_global', 'int', ['pointer', 'pointer']);
const strictEquals = n('napi_strict_equals', 'int',
  ['pointer', 'pointer', 'pointer', 'pointer']);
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
  const slot = Memory.alloc(Process.pointerSize);
  if (getAndClearException(env, slot) !== 0) return null;
  let value = slot.readPointer();
  if (value.isNull()) return null;

  // Keep thrown objects in the current handle scope. Reading their message
  // must not create a persistent reference or report a second exception.
  const kind = Memory.alloc(4);
  if (typeOf(env, value, kind) !== 0) return null;
  if (kind.readS32() === 6 || kind.readS32() === 7) {
    const status = getProperty(env, value, Memory.allocUtf8String('message'), slot);
    if (status !== 0) {
      if (status === 10) getAndClearException(env, slot);
      return null;
    }
    value = slot.readPointer();
    if (typeOf(env, value, kind) !== 0) return null;
  }
  if (kind.readS32() !== 4) return null;

  if (readString(env, value, ptr(0), 0, slot) !== 0) return null;
  const size = slot.readU64().toNumber();
  const bytes = Memory.alloc(size + 1);
  if (readString(env, value, bytes, size + 1, slot) !== 0) return null;
  return bytes.readUtf8String();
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

function engineMethod(names) {
  for (const name of names) {
    const cached = resolvedEngineMethods.get(name);
    if (cached !== undefined) return cached;
    const address = napi.findExportByName(name);
    if (address !== null) {
      resolvedEngineMethods.set(name, address);
      return address;
    }
  }
  throw new Error(`Unsupported Ark runtime: ${names.join(' / ')}`);
}

const resolvedVms = new Map();

function vmFromEnv(env) {
  const key = env.toString();
  const cached = resolvedVms.get(key);
  if (cached !== undefined) return cached;

  const address = engineMethod(VM_GETTER_NAMES);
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

function rejectPending(error) {
  for (const task of pending.splice(0)) task.reject(error);
}

function dispatch(env, threadId) {
  try {
    run(env, threadId);
  } catch (error) {
    rejectPending(error);
  }
}

function startLoop(env) {
  vmFromEnv(env);
  const loop = out(slot => getLoop(env, slot), 'get UV loop');
  const handle = Memory.alloc(asyncSize(1)); // UV_ASYNC is handle type 1.
  const callback = new NativeCallback(() => dispatch(env, Process.getCurrentThreadId()),
    'void', ['pointer']);
  check(asyncInit(loop, handle, callback), 'initialize UV async');
  loopHandle = handle;
  asyncCallback = callback;
}

function seed() {
  if (seedListener !== null) return;
  let seeded = false;
  seedListener = Interceptor.attach(napi.getExportByName('napi_get_cb_info'), {
    onEnter(args) {
      if (seeded) return;
      seeded = true;
      const env = args[0];
      let error;
      try {
        startLoop(env);
        dispatch(env, this.threadId);
      } catch (cause) {
        error = cause;
      } finally {
        // Detach after the intercepted call returns. On initialization
        // failure, reject this batch once a new batch can attach a listener.
        setTimeout(() => {
          seedListener.detach();
          seedListener = null;
          if (error !== undefined) rejectPending(error);
        }, 0);
      }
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
    if (this.ref === null) return;
    if (this.releasing !== undefined) return this.releasing;

    this.releasing = Ark.perform(() => {
      check(deleteReference(this.env, this.ref), 'release value');
      this.ref = null;
    }).finally(() => {
      this.releasing = undefined;
    });
    return this.releasing;
  }
}

function context(env, vm, threadId) {
  function property(object, name) {
    const key = Memory.allocUtf8String(name);
    return out(slot => getProperty(env, toValue(env, object), key, slot),
      `get property ${name}`);
  }

  function valueKind(value) {
    const kind = Memory.alloc(4);
    check(typeOf(env, value, kind), 'property value type');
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
    const global = out(slot => getGlobal(env, slot), 'get global object');
    const object = property(global, 'Object');
    const root = property(object, 'prototype');
    const parentOf = property(object, 'getPrototypeOf');
    const ownNames = property(object, 'getOwnPropertyNames');
    const descriptorOf = property(object, 'getOwnPropertyDescriptor');
    const invoke = (fn, ...args) => out(slot => callFunction(env, object, fn,
      args.length, argumentsArray(env, args), slot), 'inspect properties');

    const same = Memory.alloc(1);
    const length = Memory.alloc(4);
    const seen = new Set(['constructor']);
    const methods = [];
    while (valueKind(holder) !== 1) {
      check(strictEquals(env, holder, root, same), 'compare prototype');
      if (same.readU8() !== 0) break;
      const names = invoke(ownNames, holder);
      check(getArrayLength(env, names, length), 'method name count');
      for (let i = 0; i < length.readU32(); i++) {
        const key = out(slot => getElement(env, names, i, slot), 'method name');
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

  // JSFunction keeps its Method pointer and a cached code entry side by side,
  // and both mirror the same entry. Cached references dispatch through exactly
  // these slots, so rewriting them redirects calls that never look the property
  // up again. A napi function fills the same object layout, so its state can be
  // transplanted onto the target and copied back for restore.
  const functionLayouts = new Map();
  const hookedObjects = new Set();
  const FUNCTION_COPY_SIZE = 80;

  function functionLayout(handle) {
    const object = handle.readPointer();
    const cached = functionLayouts.get(object.toString());
    if (cached !== undefined) return cached;

    for (const methodOffset of [24, 32, 16, 40, 48]) {
      let method;
      let entry;
      let methodEntry;
      try {
        method = object.add(methodOffset).readPointer();
        entry = object.add(methodOffset + Process.pointerSize).readPointer();
        if (method.isNull() || !method.and(7).equals(ptr(0))) continue;
        methodEntry = method.add(32).readPointer();
      } catch (error) {
        continue;
      }
      // Both sides hold one code entry; that invariant holds on every version
      // no matter where the fields sit.
      if (!methodEntry.equals(entry)) continue;
      const layout = { object, methodOffset };
      functionLayouts.set(object.toString(), layout);
      return layout;
    }
    throw new Error('Unable to locate the JSFunction method slots');
  }

  // An AOT-compiled method keeps an interpreter bridge in the JSThread; a
  // deopt hands the method back to that bridge without losing the frame.
  // These offsets and slots were verified on the x86_64 7.0 runtime.
  const DEOPT_RUNTIME = {
    size: 12091392,
    bridgeSlot: 896,
    getThread: 0x6c79b0,
    clearAot: 0x68cda0,
    clearFlags: 0x672fe0
  };

  function deoptRuntime() {
    for (const module of Process.enumerateModules()) {
      if (module.name !== 'libark_jsruntime.so' || module.size !== DEOPT_RUNTIME.size) continue;
      try {
        if (module.base.add(DEOPT_RUNTIME.getThread).readU8() !== 0x50) continue;
        if (module.base.add(DEOPT_RUNTIME.clearAot).readU8() !== 0x48) continue;
        if (module.base.add(DEOPT_RUNTIME.clearFlags).readU8() !== 0x80) continue;
      } catch (error) {
        continue;
      }
      return module;
    }
    throw new Error('deopt is not supported on this runtime');
  }
  function snapshotWords(source, size) {
    const words = [];
    for (let offset = 0; offset < size; offset += Process.pointerSize) {
      words.push(source.add(offset).readPointer());
    }
    return words;
  }

  function restoreWords(destination, words) {
    words.forEach((word, index) => {
      destination.add(index * Process.pointerSize).writePointer(word);
    });
  }

  function copyWords(destination, source) {
    restoreWords(destination, snapshotWords(source, FUNCTION_COPY_SIZE));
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

    methods(object) {
      return callableNames(toValue(env, object), false);
    },

    statics(type) {
      return callableNames(toValue(env, type), true);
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

    invoke(fn, receiver, ...args) {
      const values = argumentsArray(env, args);
      const result = out(slot => callFunction(env, toValue(env, receiver),
        toValue(env, fn), args.length, values, slot), 'invoke function');
      return fromValue(env, result);
    },

    // Clear the method AOT flag and hand the entry back to the interpreter
    // bridge the runtime keeps for exactly this transition.
    deopt(fn) {
      const layout = functionLayout(toValue(env, fn));
      const method = layout.object.add(layout.methodOffset).readPointer();
      const field = method.add(16).readU64();
      if (field.shr(61).and(1).toNumber() === 0) return false;
      const fast = field.shr(63).and(1).toNumber() === 1;
      const module = deoptRuntime();
      const getThread = new NativeFunction(module.base.add(DEOPT_RUNTIME.getThread),
        'pointer', []);
      const clearAot = new NativeFunction(module.base.add(DEOPT_RUNTIME.clearAot),
        'void', ['pointer', 'pointer']);
      const clearFlags = new NativeFunction(module.base.add(DEOPT_RUNTIME.clearFlags),
        'void', ['pointer']);
      const thread = getThread();
      if (thread.isNull()) throw new Error('deopt: no current thread');
      const slot = DEOPT_RUNTIME.bridgeSlot * Process.pointerSize +
        (fast ? Process.pointerSize : 0);
      const entry = thread.add(slot).readPointer();
      clearAot(method, entry);
      layout.object.add(layout.methodOffset + Process.pointerSize).writePointer(entry);
      clearFlags(layout.object);
      return true;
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
      const originalValue = property(receiver, name);
      const original = new ArkReference(env, originalValue);
      const wasOwn = this.hasOwn(receiver, name);
      const key = Memory.allocUtf8String(name);
      const layout = functionLayout(toValue(env, originalValue));
      if (hookedObjects.has(layout.object.toString())) {
        throw new Error(`${name} is already hooked`);
      }
      hookedObjects.add(layout.object.toString());
      const originalWords = snapshotWords(layout.object, FUNCTION_COPY_SIZE);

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
          // The clone holds the original state under a separate object, so
          // calling it never disturbs the object that is being called.
          const callOriginal = (...newArgs) => {
            const actual = newArgs.length === 0 ? rawArgs : newArgs;
            const values = actual.length === 0
              ? Memory.alloc(Process.pointerSize)
              : argumentsArray(callEnv, actual);
            const result = out(slot => callFunction(callEnv, self,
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
          throwError(callEnv, ptr(0),
            Memory.allocUtf8String(String(error.message || error)));
          return ptr(0);
        }
      }, 'pointer', ['pointer', 'pointer']);

      const functionValue = out(slot => createFunction(env, key, utf8Length(name),
        callback, ptr(0), slot), `create hook ${name}`);
      check(setProperty(env, target.value(env), key, functionValue),
        `hook ${name}`);

      const cloneCallback = new NativeCallback((callEnv, info) => ptr(0),
        'pointer', ['pointer', 'pointer']);
      const cloneValue = out(slot => createFunction(env, key, utf8Length(name),
        cloneCallback, ptr(0), slot), `create ${name} clone`);
      restoreWords(toValue(env, cloneValue).readPointer(), originalWords);
      const clone = new ArkReference(env, cloneValue);

      copyWords(layout.object, toValue(env, functionValue).readPointer());

      const hook = {
        restore() {
          return Ark.perform(ark => {
            restoreWords(layout.object, originalWords);
            hookedObjects.delete(layout.object.toString());
            if (wasOwn) ark.set(target, name, original);
            else ark.delete(target, name);
          })
            .then(() => Promise.all([target.release(), original.release(),
              clone.release()]))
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
      const task = { callback, resolve, reject };
      pending.push(task);
      try {
        if (loopHandle === null) seed();
        else if (!running) check(asyncSend(loopHandle), 'schedule ArkTS work');
      } catch (error) {
        const index = pending.indexOf(task);
        if (index !== -1) pending.splice(index, 1);
        reject(error);
      }
    });
  },

  Reference: ArkReference,

  dispose() {
    return new Promise((resolve, reject) => {
      Ark.perform(() => {
        if (hooks.size !== 0) throw new Error('Restore hooks before disposing');
        disposed = true;
        rejectPending(new Error('Ark bridge has been disposed'));
        closeCallback = new NativeCallback(() => {
          // Keep the native callback alive until it has returned. The caller
          // may unload this script as soon as the promise resolves.
          setTimeout(() => {
            loopHandle = null;
            asyncCallback = null;
            closeCallback = null;
            resolve();
          }, 0);
        }, 'void', ['pointer']);
        asyncClose(loopHandle, closeCallback);
      }).catch(reject);
    });
  }
};
