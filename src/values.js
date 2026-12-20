'use strict';

const state = require('./state');
const { bindings, utf8Length } = require('./native');
const { check, out } = require('./errors');
const promises = require('./promise');

const errorTypes = { Error, TypeError, RangeError, ReferenceError, SyntaxError, URIError, EvalError, AggregateError };
const errorOrigins = new WeakMap();
const errorReferences = new Map();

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
  if (value instanceof Promise) return promises.toArk(env, value);
  if (value instanceof Error) {
    const original = errorOrigins.get(value);
    if (original !== undefined && original.ref !== null) return original.value(env);
    const name = value.constructor.name;
    const type = Object.hasOwn(errorTypes, name) ? name : 'Error';
    const global = out(slot => bindings.getGlobal(env, slot), 'global');
    const constructor = out(slot => bindings.getProperty(env, global,
      Memory.allocUtf8String(type), slot), 'error constructor');
    const args = type === 'AggregateError' ? [value.errors, value.message] : [value.message];
    const error = out(slot => bindings.newInstance(env, constructor, args.length,
      argumentsArray(env, args), slot), 'create error');
    for (const name of ['name', 'stack', 'code', 'cause']) {
      if (value[name] !== undefined) {
        check(bindings.setProperty(env, error, Memory.allocUtf8String(name),
          toValue(env, value[name])), 'error ' + name);
      }
    }
    return error;
  }
  if (value === undefined) return out(slot => bindings.getUndefined(env, slot), 'undefined');
  if (value === null) return out(slot => bindings.getNull(env, slot), 'null');
  if (typeof value === 'boolean') {
    return out(slot => bindings.getBoolean(env, value ? 1 : 0, slot), 'boolean');
  }
  if (typeof value === 'number') {
    return out(slot => bindings.createDouble(env, value, slot), 'number');
  }
  if (typeof value === 'string') {
    const bytes = Memory.allocUtf8String(value);
    return out(slot => bindings.createString(env, bytes, utf8Length(value), slot), 'string');
  }
  if (Array.isArray(value)) {
    const array = out(slot => bindings.createArray(env, value.length, slot), 'array');
    value.forEach((item, index) => {
      check(bindings.setElement(env, array, index, toValue(env, item)), 'array element');
    });
    return array;
  }
  if (Object.getPrototypeOf(value) === Object.prototype) {
    const object = out(slot => bindings.createObject(env, slot), 'object');
    for (const [name, item] of Object.entries(value)) {
      check(bindings.setProperty(env, object, Memory.allocUtf8String(name),
        toValue(env, item)), `object property ${name}`);
    }
    return object;
  }
  throw new TypeError('Unsupported ArkTS argument');
}

function fromValue(env, value) {
  const kind = Memory.alloc(4);
  check(bindings.typeOf(env, value, kind), 'typeof');
  switch (kind.readS32()) {
    case 0: return undefined;
    case 1: return null;
    case 3: {
      const result = Memory.alloc(8);
      check(bindings.readDouble(env, value, result), 'read number');
      return result.readDouble();
    }
    case 4: {
      const length = Memory.alloc(Process.pointerSize);
      check(bindings.readString(env, value, ptr(0), 0, length), 'string length');
      const size = length.readU64().toNumber();
      const bytes = Memory.alloc(size + 1);
      check(bindings.readString(env, value, bytes, size + 1, length), 'read string');
      return bytes.readUtf8String();
    }
    case 2: {
      const result = Memory.alloc(1);
      check(bindings.readBoolean(env, value, result), 'read boolean');
      return result.readU8() !== 0;
    }
    case 6: {
      const flag = Memory.alloc(1);
      check(bindings.isPromise(env, value, flag), 'is promise');
      if (flag.readU8() !== 0) return promises.fromArk(env, value);
      check(bindings.isError(env, value, flag), 'is error');
      if (flag.readU8() !== 0) return errorFromValue(env, value);
      const array = Memory.alloc(1);
      check(bindings.isArray(env, value, array), 'is array');
      if (array.readU8() === 0) return new ArkReference(env, value);
      const count = Memory.alloc(4);
      check(bindings.getArrayLength(env, value, count), 'array length');
      const items = [];
      for (let i = 0; i < count.readU32(); i++) {
        items.push(fromValue(env, out(slot => bindings.getElement(env, value, i, slot),
          'array element')));
      }
      return items;
    }
    default: return new ArkReference(env, value);
  }
}

function releaseError(reference, native = true) {
  const id = errorReferences.get(reference);
  errorReferences.delete(reference);
  const ref = reference.ref;
  reference.ref = null;
  if (native && ref !== null) check(bindings.deleteReference(reference.env, ref), 'release error');
  Script.unbindWeak(id);
}

function errorFromValue(env, value) {
  const read = name => fromValue(env, out(slot => bindings.getProperty(env, value,
    Memory.allocUtf8String(name), slot), 'error ' + name));
  const name = read('name');
  const constructor = Object.hasOwn(errorTypes, name) ? errorTypes[name] : Error;
  const message = read('message');
  const error = name === 'AggregateError'
    ? new AggregateError(read('errors'), message) : new constructor(message);
  for (const name of ['name', 'stack', 'code', 'cause']) {
    const field = read(name);
    if (field !== undefined) error[name] = field;
  }
  const reference = new ArkReference(env, value);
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
}

// A persistent handle to a value in one ArkTS env. Values that cross into the
// host are wrapped in a reference so they stay valid between callbacks.
class ArkReference {
  constructor(env, value) {
    this.env = env;
    this.ref = out(slot => bindings.createReference(env, value, 1, slot),
      'retain value');
  }

  value(env) {
    if (!this.env.equals(env) || this.ref === null) {
      throw new Error('Reference belongs to another env or was released');
    }
    return out(slot => bindings.getReferenceValue(env, this.ref, slot),
      'get reference');
  }

  release() {
    if (this.ref === null) return Promise.resolve();
    if (this.releasing !== undefined) return this.releasing;

    this.releasing = state.perform(() => {
      check(bindings.deleteReference(this.env, this.ref), 'release value');
      this.ref = null;
    }).finally(() => {
      this.releasing = undefined;
    });
    return this.releasing;
  }
}

module.exports = { argumentsArray, toValue, fromValue, ArkReference, dispose };