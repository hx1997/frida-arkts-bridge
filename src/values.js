'use strict';

const state = require('./state');
const { bindings, utf8Length } = require('./native');
const { check, out } = require('./errors');
const promises = require('./promise');

const errorTypes = { Error, TypeError, RangeError, ReferenceError, SyntaxError, URIError, EvalError, AggregateError };
const errorOrigins = new WeakMap();
const errorReferences = new Map();
const trackedReferences = new Set();
const wrapperTargets = new WeakMap();

const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;
const MAX_DEPTH = 32;

const TYPED_ARRAY_CTORS = [
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  typeof BigInt64Array === 'function' ? BigInt64Array : null,
  typeof BigUint64Array === 'function' ? BigUint64Array : null
];

function registerWrapper(proxy, target) {
  wrapperTargets.set(proxy, target);
}

function unwrapHandle(value) {
  if (value !== null && typeof value === 'object') {
    const wrapped = wrapperTargets.get(value);
    if (wrapped !== undefined) return wrapped;
    if (typeof value.$unwrap === 'function') return value.$unwrap();
  }
  return value;
}

function objectTag(value) {
  return Object.prototype.toString.call(value);
}

function typedArrayTypeIndex(value) {
  for (let i = 0; i < TYPED_ARRAY_CTORS.length; i++) {
    const Ctor = TYPED_ARRAY_CTORS[i];
    if (Ctor !== null && value instanceof Ctor) return i;
  }
  return -1;
}

function binaryBytes(value) {
  if (value instanceof ArrayBuffer || objectTag(value) === '[object ArrayBuffer]') {
    return { kind: 'arraybuffer', typeIndex: -1, bytes: new Uint8Array(value) };
  }
  if (value instanceof DataView || objectTag(value) === '[object DataView]') {
    return {
      kind: 'dataview',
      typeIndex: -1,
      bytes: new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    };
  }
  const typeIndex = typedArrayTypeIndex(value);
  if (typeIndex !== -1) {
    return {
      kind: 'typedarray',
      typeIndex,
      length: value.length,
      bytes: new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    };
  }
  return null;
}

function readNativeBytes(address, byteLength) {
  if (byteLength === 0) return new Uint8Array(0);
  const raw = address.readByteArray(byteLength);
  if (raw === null) throw new Error('Unable to read native binary buffer');
  return new Uint8Array(raw);
}

function writeNativeBytes(address, bytes) {
  if (bytes.byteLength === 0) return;
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    address.writeByteArray(bytes.buffer);
  } else {
    address.writeByteArray(bytes.slice().buffer);
  }
}

function probeBinaryValue(env, value) {
  const flag = Memory.alloc(1);
  if (bindings.isTypedArray !== null &&
      bindings.isTypedArray(env, value, flag) === 0 && flag.readU8() !== 0) {
    const typeSlot = Memory.alloc(4);
    const lengthSlot = Memory.alloc(Process.pointerSize);
    const dataSlot = Memory.alloc(Process.pointerSize);
    const bufferSlot = Memory.alloc(Process.pointerSize);
    const offsetSlot = Memory.alloc(Process.pointerSize);
    check(bindings.getTypedArrayInfo(env, value, typeSlot, lengthSlot, dataSlot,
      bufferSlot, offsetSlot), 'typedarray info');
    const typeIndex = typeSlot.readS32();
    const Ctor = TYPED_ARRAY_CTORS[typeIndex] || Uint8Array;
    const elementCount = lengthSlot.readU64().toNumber();
    const byteLength = elementCount * (Ctor.BYTES_PER_ELEMENT || 1);
    return {
      kind: 'typedarray',
      typeIndex,
      Ctor,
      name: Ctor.name,
      length: elementCount,
      byteLength,
      data: dataSlot.readPointer()
    };
  }
  if (bindings.isDataView !== null &&
      bindings.isDataView(env, value, flag) === 0 && flag.readU8() !== 0) {
    const lengthSlot = Memory.alloc(Process.pointerSize);
    const dataSlot = Memory.alloc(Process.pointerSize);
    const bufferSlot = Memory.alloc(Process.pointerSize);
    const offsetSlot = Memory.alloc(Process.pointerSize);
    check(bindings.getDataViewInfo(env, value, lengthSlot, dataSlot,
      bufferSlot, offsetSlot), 'dataview info');
    return {
      kind: 'dataview',
      name: 'DataView',
      byteLength: lengthSlot.readU64().toNumber(),
      data: dataSlot.readPointer()
    };
  }
  if (bindings.isArrayBuffer !== null &&
      bindings.isArrayBuffer(env, value, flag) === 0 && flag.readU8() !== 0) {
    const dataSlot = Memory.alloc(Process.pointerSize);
    const lengthSlot = Memory.alloc(Process.pointerSize);
    check(bindings.getArrayBufferInfo(env, value, dataSlot, lengthSlot),
      'arraybuffer info');
    return {
      kind: 'arraybuffer',
      name: 'ArrayBuffer',
      byteLength: lengthSlot.readU64().toNumber(),
      data: dataSlot.readPointer()
    };
  }
  return null;
}

function readBytes(env, value, offset = 0, length) {
  const info = probeBinaryValue(env, toValue(env, value));
  if (info === null) {
    throw new TypeError('Expected an ArkTS ArrayBuffer, TypedArray, or DataView');
  }
  if (!Number.isInteger(offset) || offset < 0 || offset > info.byteLength) {
    throw new RangeError('Byte offset out of range');
  }
  const available = info.byteLength - offset;
  const count = length === undefined ? available : Math.min(length, available);
  if (!Number.isInteger(count) || count < 0) {
    throw new RangeError('Invalid byte length');
  }
  if (count === 0) return new Uint8Array(0);
  return readNativeBytes(info.data.add(offset), count);
}

function writeBytes(env, value, data, offset = 0) {
  const info = probeBinaryValue(env, toValue(env, value));
  if (info === null) {
    throw new TypeError('Expected an ArkTS ArrayBuffer, TypedArray, or DataView');
  }
  const source = binaryBytes(data);
  if (source === null) {
    throw new TypeError('Expected an ArrayBuffer, TypedArray, or DataView');
  }
  if (!Number.isInteger(offset) || offset < 0 || offset + source.bytes.byteLength > info.byteLength) {
    throw new RangeError('Byte write exceeds target buffer bounds');
  }
  writeNativeBytes(info.data.add(offset), source.bytes);
  return source.bytes.byteLength;
}

function readNapiString(env, value) {
  const length = Memory.alloc(Process.pointerSize);
  check(bindings.readString(env, value, ptr(0), 0, length), 'string length');
  const size = length.readU64().toNumber();
  if (size === 0) return '';
  const bytes = Memory.alloc(size + 1);
  check(bindings.readString(env, value, bytes, size + 1, length), 'read string');
  return bytes.readUtf8String(size);
}

function argumentsArray(env, values, visiting, depth) {
  if (values.length === 0) return ptr(0);
  const array = Memory.alloc(values.length * Process.pointerSize);
  values.forEach((value, index) => {
    array.add(index * Process.pointerSize).writePointer(toValue(env, value, visiting, depth));
  });
  return array;
}

function createBigIntValue(env, value) {
  if (bindings.createBigIntInt64 !== null && value >= MIN_INT64 && value <= MAX_INT64) {
    return out(slot => bindings.createBigIntInt64(env, int64(value.toString()), slot),
      'create bigint');
  }
  const global = out(slot => bindings.getGlobal(env, slot), 'global');
  const ctor = out(slot => bindings.getProperty(env, global,
    Memory.allocUtf8String('BigInt'), slot), 'BigInt constructor');
  const str = toValue(env, value.toString());
  const args = Memory.alloc(Process.pointerSize);
  args.writePointer(str);
  return out(slot => bindings.callFunction(env, global, ctor, 1, args, slot),
    'create arbitrary bigint');
}

function readBigIntValue(env, value) {
  if (bindings.getValueBigIntInt64 !== null) {
    const numSlot = Memory.alloc(8);
    const losslessSlot = Memory.alloc(1);
    if (bindings.getValueBigIntInt64(env, value, numSlot, losslessSlot) === 0 &&
        losslessSlot.readU8() !== 0) {
      return BigInt(numSlot.readS64().toString());
    }
  }
  if (bindings.coerceToString !== null) {
    const strVal = out(slot => bindings.coerceToString(env, value, slot), 'bigint to string');
    return BigInt(readNapiString(env, strVal));
  }
  throw new Error('Unable to decode BigInt value on this runtime');
}

function toValue(env, value, visiting = null, depth = 0) {
  const unwrapped = unwrapHandle(value);
  if (unwrapped instanceof ArkReference) return unwrapped.value(env);
  if (unwrapped !== null && typeof unwrapped === 'object' && typeof unwrapped.value === 'function' &&
      unwrapped._isArkHandle === true) {
    return unwrapped.value(env);
  }
  if (unwrapped instanceof NativePointer) return unwrapped;
  if (unwrapped instanceof Promise) return promises.toArk(env, unwrapped);
  if (unwrapped instanceof Error) {
    const original = errorOrigins.get(unwrapped);
    if (original !== undefined && original.ref !== null) return original.value(env);
    const name = unwrapped.constructor.name;
    const type = Object.hasOwn(errorTypes, name) ? name : 'Error';
    const global = out(slot => bindings.getGlobal(env, slot), 'global');
    const constructor = out(slot => bindings.getProperty(env, global,
      Memory.allocUtf8String(type), slot), 'error constructor');
    const args = type === 'AggregateError' ? [unwrapped.errors, unwrapped.message] : [unwrapped.message];
    const error = out(slot => bindings.newInstance(env, constructor, args.length,
      argumentsArray(env, args, visiting, depth + 1), slot), 'create error');
    for (const field of ['name', 'stack', 'code', 'cause']) {
      if (unwrapped[field] !== undefined) {
        check(bindings.setProperty(env, error, Memory.allocUtf8String(field),
          toValue(env, unwrapped[field], visiting, depth + 1)), 'error ' + field);
      }
    }
    return error;
  }
  if (unwrapped === undefined) return out(slot => bindings.getUndefined(env, slot), 'undefined');
  if (unwrapped === null) return out(slot => bindings.getNull(env, slot), 'null');
  if (typeof unwrapped === 'boolean') {
    return out(slot => bindings.getBoolean(env, unwrapped ? 1 : 0, slot), 'boolean');
  }
  if (typeof unwrapped === 'number') {
    return out(slot => bindings.createDouble(env, unwrapped, slot), 'number');
  }
  if (typeof unwrapped === 'bigint') {
    return createBigIntValue(env, unwrapped);
  }
  if (typeof unwrapped === 'string') {
    const bytes = Memory.allocUtf8String(unwrapped);
    return out(slot => bindings.createString(env, bytes, utf8Length(unwrapped), slot), 'string');
  }

  const binary = binaryBytes(unwrapped);
  if (binary !== null) {
    if (bindings.createArrayBuffer === null) {
      throw new Error('Binary conversion requires napi_create_arraybuffer');
    }
    const dataSlot = Memory.alloc(Process.pointerSize);
    const ab = out(slot => bindings.createArrayBuffer(env, binary.bytes.byteLength, dataSlot, slot),
      'create arraybuffer');
    writeNativeBytes(dataSlot.readPointer(), binary.bytes);
    if (binary.kind === 'arraybuffer') return ab;
    if (binary.kind === 'dataview') {
      if (bindings.createDataView === null) {
        throw new Error('DataView conversion requires napi_create_dataview');
      }
      return out(slot => bindings.createDataView(env, binary.bytes.byteLength, ab, 0, slot),
        'create dataview');
    }
    if (bindings.createTypedArray === null) {
      throw new Error('TypedArray conversion requires napi_create_typedarray');
    }
    return out(slot => bindings.createTypedArray(env, binary.typeIndex, binary.length, ab, 0, slot),
      'create typedarray');
  }

  if (unwrapped instanceof Date || objectTag(unwrapped) === '[object Date]') {
    const ms = unwrapped.getTime();
    if (bindings.createDate !== null) {
      return out(slot => bindings.createDate(env, ms, slot), 'create date');
    }
    const global = out(slot => bindings.getGlobal(env, slot), 'global');
    const ctor = out(slot => bindings.getProperty(env, global,
      Memory.allocUtf8String('Date'), slot), 'Date constructor');
    const args = argumentsArray(env, [ms], visiting, depth + 1);
    return out(slot => bindings.newInstance(env, ctor, 1, args, slot), 'new Date');
  }

  if (unwrapped instanceof RegExp || objectTag(unwrapped) === '[object RegExp]') {
    const global = out(slot => bindings.getGlobal(env, slot), 'global');
    const ctor = out(slot => bindings.getProperty(env, global,
      Memory.allocUtf8String('RegExp'), slot), 'RegExp constructor');
    const args = argumentsArray(env, [unwrapped.source, unwrapped.flags], visiting, depth + 1);
    return out(slot => bindings.newInstance(env, ctor, 2, args, slot), 'new RegExp');
  }

  if (typeof unwrapped !== 'object') {
    throw new TypeError('Unsupported ArkTS argument');
  }
  if (depth >= MAX_DEPTH) {
    throw new RangeError('ArkTS argument nesting exceeds maximum depth');
  }
  const seen = visiting === null ? new Set() : visiting;
  if (seen.has(unwrapped)) {
    throw new TypeError('Cyclic ArkTS argument');
  }
  seen.add(unwrapped);
  try {
    if (Array.isArray(unwrapped)) {
      const array = out(slot => bindings.createArray(env, unwrapped.length, slot), 'array');
      for (let i = 0; i < unwrapped.length; i++) {
        check(bindings.setElement(env, array, i, toValue(env, unwrapped[i], seen, depth + 1)),
          'array element');
      }
      return array;
    }
    const proto = Object.getPrototypeOf(unwrapped);
    if (proto === Object.prototype || proto === null) {
      const object = out(slot => bindings.createObject(env, slot), 'object');
      for (const [name, item] of Object.entries(unwrapped)) {
        check(bindings.setProperty(env, object, Memory.allocUtf8String(name),
          toValue(env, item, seen, depth + 1)), `object property ${name}`);
      }
      return object;
    }
  } finally {
    seen.delete(unwrapped);
  }
  throw new TypeError('Unsupported ArkTS argument');
}

function isWrapped(value) {
  return value !== null && value !== undefined &&
    (typeof value === 'object' || typeof value === 'function') &&
    wrapperTargets.has(value);
}

function wrapTracked(ref) {
  return state.wrapReference !== null ? state.wrapReference(ref) : ref;
}

function trackInScope(ref, scope) {
  const targetScope = scope !== undefined ? scope : state.activeScope;
  if (targetScope !== null && targetScope !== undefined) {
    targetScope.track(ref);
  }
  return ref;
}

function fromValue(env, value, scope, seenArrays = null) {
  const kind = Memory.alloc(4);
  check(bindings.typeOf(env, value, kind), 'typeof');
  switch (kind.readS32()) {
    case 0: return undefined;
    case 1: return null;
    case 2: {
      const result = Memory.alloc(1);
      check(bindings.readBoolean(env, value, result), 'read boolean');
      return result.readU8() !== 0;
    }
    case 3: {
      const result = Memory.alloc(8);
      check(bindings.readDouble(env, value, result), 'read number');
      return result.readDouble();
    }
    case 4: return readNapiString(env, value);
    case 9: return readBigIntValue(env, value);
    case 6: {
      const flag = Memory.alloc(1);
      check(bindings.isPromise(env, value, flag), 'is promise');
      if (flag.readU8() !== 0) return promises.fromArk(env, value);
      check(bindings.isError(env, value, flag), 'is error');
      if (flag.readU8() !== 0) return errorFromValue(env, value);
      if (bindings.isDate !== null &&
          bindings.isDate(env, value, flag) === 0 && flag.readU8() !== 0 &&
          bindings.getDateValue !== null) {
        const ms = Memory.alloc(8);
        check(bindings.getDateValue(env, value, ms), 'read date');
        return new Date(ms.readDouble());
      }
      const binary = probeBinaryValue(env, value);
      if (binary !== null) {
        const bytes = readNativeBytes(binary.data, binary.byteLength);
        if (binary.kind === 'arraybuffer') return bytes.buffer;
        if (binary.kind === 'dataview') return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return new binary.Ctor(bytes.buffer, bytes.byteOffset, binary.length);
      }
      const array = Memory.alloc(1);
      check(bindings.isArray(env, value, array), 'is array');
      if (array.readU8() === 0) return wrapTracked(trackInScope(new ArkReference(env, value), scope));

      const activeSeen = seenArrays === null ? [] : seenArrays;
      const eq = Memory.alloc(1);
      for (let i = 0; i < activeSeen.length; i++) {
        if (bindings.strictEquals(env, activeSeen[i].raw, value, eq) === 0 && eq.readU8() !== 0) {
          return activeSeen[i].target;
        }
      }
      const count = Memory.alloc(4);
      check(bindings.getArrayLength(env, value, count), 'array length');
      const items = [];
      activeSeen.push({ raw: value, target: items });
      try {
        const n = count.readU32();
        for (let i = 0; i < n; i++) {
          items.push(fromValue(env, out(slot => bindings.getElement(env, value, i, slot),
            'array element'), scope, activeSeen));
        }
      } finally {
        activeSeen.pop();
      }
      return items;
    }
    default: return wrapTracked(trackInScope(new ArkReference(env, value), scope));
  }
}

function releaseError(reference, native = true) {
  const id = errorReferences.get(reference);
  errorReferences.delete(reference);
  const ref = reference.ref;
  reference.ref = null;
  reference._released = true;
  if (native && ref !== null) check(bindings.deleteReference(reference.env, ref), 'release error');
  if (id !== undefined) Script.unbindWeak(id);
}

function errorFromValue(env, value) {
  const read = name => fromValue(env, out(slot => bindings.getProperty(env, value,
    Memory.allocUtf8String(name), slot), 'error ' + name), null);
  const name = read('name');
  const constructor = Object.hasOwn(errorTypes, name) ? errorTypes[name] : Error;
  const message = read('message');
  const error = name === 'AggregateError'
    ? new AggregateError(read('errors'), message) : new constructor(message);
  for (const field of ['name', 'stack', 'code', 'cause']) {
    const val = read(field);
    if (val !== undefined) error[field] = val;
  }
  const reference = new ArkReference(env, value, false);
  errorOrigins.set(error, reference);
  const id = Script.bindWeak(error, () => {
    if (reference.ref === null || state.disposed) return;
    state.perform(() => releaseError(reference)).catch(failure => {
      if (!state.disposed) console.error(failure);
    });
  });
  errorReferences.set(reference, id);
  return error;
}

function dispose(native = true) {
  for (const reference of errorReferences.keys()) releaseError(reference, native);
  for (const reference of Array.from(trackedReferences)) {
    if (native) {
      reference._releaseSync(reference.env);
    } else {
      reference._detachLocal();
    }
  }
  trackedReferences.clear();
}

// A persistent handle to a value in one ArkTS env. Values that cross into the
// host are wrapped in a reference so they stay valid between callbacks.
class ArkReference {
  constructor(env, value, enableWeak = true) {
    this.env = env;
    this.ref = out(slot => bindings.createReference(env, value, 1, slot),
      'retain value');
    this._scope = null;
    this._released = false;
    this._weakId = null;
    if (enableWeak) {
      trackedReferences.add(this);
      const refHolder = { env, ref: this.ref, released: false };
      this._holder = refHolder;
      this._weakId = Script.bindWeak(this, () => {
        if (refHolder.released || refHolder.ref === null || state.disposed) return;
        refHolder.released = true;
        const staleRef = refHolder.ref;
        refHolder.ref = null;
        state.perform(() => {
          bindings.deleteReference(refHolder.env, staleRef);
        }).catch(() => {});
      });
    } else {
      this._holder = null;
    }
  }

  value(env) {
    if (!this.env.equals(env) || this.ref === null) {
      throw new Error('Reference belongs to another env or was released');
    }
    return out(slot => bindings.getReferenceValue(env, this.ref, slot),
      'get reference');
  }

  $retain() {
    if (this._scope !== null) this._scope.untrack(this);
    return this;
  }

  _detachLocal() {
    this._released = true;
    if (this._scope !== null) this._scope.untrack(this);
    trackedReferences.delete(this);
    if (this._holder !== null) {
      this._holder.released = true;
      this._holder.ref = null;
    }
    if (this._weakId !== null) {
      try { Script.unbindWeak(this._weakId); } catch (_) {}
      this._weakId = null;
    }
    this.ref = null;
  }

  _releaseSync(env) {
    const ref = this.ref;
    const targetEnv = env || this.env;
    this._detachLocal();
    if (ref !== null && targetEnv !== null) {
      check(bindings.deleteReference(targetEnv, ref), 'release value');
    }
  }

  release() {
    if (this.ref === null) {
      this._detachLocal();
      return Promise.resolve();
    }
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
  ArkReference.prototype[Symbol.asyncDispose] = function () {
    return this.release();
  };
}

module.exports = {
  argumentsArray,
  toValue,
  fromValue,
  readBytes,
  writeBytes,
  probeBinaryValue,
  readNapiString,
  registerWrapper,
  isWrapped,
  unwrapHandle,
  trackInScope,
  ArkReference,
  dispose
};
