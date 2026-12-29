'use strict';

const { bindings } = require('./native');
const { check, out } = require('./errors');
const {
  argumentsArray,
  toValue,
  probeBinaryValue,
  readNapiString
} = require('./values');

function clearException(env) {
  const slot = Memory.alloc(Process.pointerSize);
  bindings.getAndClearException(env, slot);
}

function getType(env, value) {
  const slot = Memory.alloc(4);
  if (bindings.typeOf(env, value, slot) !== 0) {
    clearException(env);
    return -1;
  }
  return slot.readS32();
}

function getObjectHelpers(env) {
  const global = out(slot => bindings.getGlobal(env, slot), 'global');
  const objectCtor = out(slot => bindings.getProperty(env, global,
    Memory.allocUtf8String('Object'), slot), 'Object');
  const rootProto = out(slot => bindings.getProperty(env, objectCtor,
    Memory.allocUtf8String('prototype'), slot), 'Object.prototype');
  const getProto = out(slot => bindings.getProperty(env, objectCtor,
    Memory.allocUtf8String('getPrototypeOf'), slot), 'Object.getPrototypeOf');
  const getOwnNames = out(slot => bindings.getProperty(env, objectCtor,
    Memory.allocUtf8String('getOwnPropertyNames'), slot), 'Object.getOwnPropertyNames');
  const getOwnDesc = out(slot => bindings.getProperty(env, objectCtor,
    Memory.allocUtf8String('getOwnPropertyDescriptor'), slot), 'Object.getOwnPropertyDescriptor');
  const valueKey = toValue(env, 'value');

  function callObject(fn, ...args) {
    const slot = Memory.alloc(Process.pointerSize);
    const status = bindings.callFunction(env, objectCtor, fn, args.length,
      argumentsArray(env, args), slot);
    if (status !== 0) {
      clearException(env);
      return null;
    }
    return slot.readPointer();
  }

  function ownDataProperty(target, key) {
    const desc = callObject(getOwnDesc, target, toValue(env, key));
    if (desc === null || getType(env, desc) !== 6) return null;
    const hasVal = Memory.alloc(1);
    if (bindings.hasOwnProperty(env, desc, valueKey, hasVal) !== 0 || hasVal.readU8() === 0) {
      clearException(env);
      return null;
    }
    const slot = Memory.alloc(Process.pointerSize);
    if (bindings.getProperty(env, desc, Memory.allocUtf8String('value'), slot) !== 0) {
      clearException(env);
      return null;
    }
    return slot.readPointer();
  }

  return { objectCtor, rootProto, getProto, getOwnNames, getOwnDesc, valueKey, callObject, ownDataProperty };
}

function safeBoundedString(env, value, maxBytes) {
  const lengthSlot = Memory.alloc(Process.pointerSize);
  if (bindings.readString(env, value, ptr(0), 0, lengthSlot) !== 0) {
    clearException(env);
    return { text: '', totalBytes: 0, truncated: false };
  }
  const totalBytes = lengthSlot.readU64().toNumber();
  if (totalBytes === 0) return { text: '', totalBytes: 0, truncated: false };
  const keep = Math.min(totalBytes, maxBytes);
  const buf = Memory.alloc(keep + 1);
  const writtenSlot = Memory.alloc(Process.pointerSize);
  if (bindings.readString(env, value, buf, keep + 1, writtenSlot) !== 0) {
    clearException(env);
    return { text: '', totalBytes, truncated: totalBytes > keep };
  }
  const written = writtenSlot.readU64().toNumber();
  return {
    text: buf.readUtf8String(written),
    totalBytes,
    truncated: totalBytes > written
  };
}

function safeClassName(env, value, helpers) {
  const type = getType(env, value);
  if (type === 7) {
    const nameVal = helpers.ownDataProperty(value, 'name');
    if (nameVal !== null && getType(env, nameVal) === 4) {
      const name = safeBoundedString(env, nameVal, 256).text;
      if (name.length > 0) return name;
    }
    return 'Function';
  }
  if (type === 6) {
    const binary = probeBinaryValue(env, value);
    if (binary !== null) return binary.name;
    const flag = Memory.alloc(1);
    if (bindings.isArray(env, value, flag) === 0 && flag.readU8() !== 0) return 'Array';
    if (bindings.isPromise(env, value, flag) === 0 && flag.readU8() !== 0) return 'Promise';
    if (bindings.isDate !== null && bindings.isDate(env, value, flag) === 0 && flag.readU8() !== 0) {
      return 'Date';
    }
    const proto = helpers.callObject(helpers.getProto, value);
    if (proto !== null && getType(env, proto) === 6) {
      const ctor = helpers.ownDataProperty(proto, 'constructor');
      if (ctor !== null && getType(env, ctor) === 7) {
        const nameVal = helpers.ownDataProperty(ctor, 'name');
        if (nameVal !== null && getType(env, nameVal) === 4) {
          const name = safeBoundedString(env, nameVal, 256).text;
          if (name.length > 0) return name;
        }
      }
    }
  }
  return 'Object';
}

function valueTypeName(env, value, type) {
  switch (type) {
    case 0: return 'undefined';
    case 1: return 'null';
    case 2: return 'boolean';
    case 3: return 'number';
    case 4: return 'string';
    case 5: return 'symbol';
    case 7: return 'function';
    case 9: return 'bigint';
    case 6: {
      const binary = probeBinaryValue(env, value);
      if (binary !== null) return 'bytes';
      const flag = Memory.alloc(1);
      if (bindings.isArray(env, value, flag) === 0 && flag.readU8() !== 0) return 'array';
      if (bindings.isPromise(env, value, flag) === 0 && flag.readU8() !== 0) return 'promise';
      if (bindings.isDate !== null && bindings.isDate(env, value, flag) === 0 && flag.readU8() !== 0) {
        return 'date';
      }
      return 'object';
    }
    default: return 'other';
  }
}

function descriptorInfo(env, desc, helpers) {
  const hasVal = Memory.alloc(1);
  if (bindings.hasOwnProperty(env, desc, helpers.valueKey, hasVal) === 0 && hasVal.readU8() !== 0) {
    const slot = Memory.alloc(Process.pointerSize);
    if (bindings.getProperty(env, desc, Memory.allocUtf8String('value'), slot) === 0) {
      return { isData: true, value: slot.readPointer() };
    }
    clearException(env);
  }
  const getSlot = Memory.alloc(Process.pointerSize);
  const setSlot = Memory.alloc(Process.pointerSize);
  const hasGetter = bindings.getProperty(env, desc, Memory.allocUtf8String('get'), getSlot) === 0 &&
    getType(env, getSlot.readPointer()) === 7;
  const hasSetter = bindings.getProperty(env, desc, Memory.allocUtf8String('set'), setSlot) === 0 &&
    getType(env, setSlot.readPointer()) === 7;
  return { isData: false, getter: hasGetter, setter: hasSetter };
}

function readBigIntText(env, value, maxBytes) {
  if (bindings.coerceToString !== null) {
    const slot = Memory.alloc(Process.pointerSize);
    if (bindings.coerceToString(env, value, slot) === 0) {
      const str = safeBoundedString(env, slot.readPointer(), Math.max(maxBytes, 256));
      return str.truncated ? `${str.text}...[truncated:${str.totalBytes}]n` : str.text + 'n';
    }
    clearException(env);
  }
  return '[BigInt]';
}

function hexPreview(address, byteLength, maxPreview = 32) {
  const n = Math.min(byteLength, maxPreview);
  if (n === 0) return '';
  const raw = address.readByteArray(n);
  if (raw === null) return '';
  const bytes = new Uint8Array(raw);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

// Inspect object structure along its prototype chain without invoking getters.
function inspectObject(env, target, options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('inspect expects an options object');
  }
  const ownOnly = options.ownOnly === true;
  const offset = options.offset !== undefined ? options.offset : 0;
  const limit = options.limit !== undefined ? options.limit : 256;
  const maxStringBytes = options.maxStringBytes !== undefined ? options.maxStringBytes : 256;
  const maxDepth = options.maxDepth !== undefined ? options.maxDepth : 16;
  let textBudget = options.textBudget !== undefined ? options.textBudget : 262144;

  const value = toValue(env, target);
  const helpers = getObjectHelpers(env);
  const className = safeClassName(env, value, helpers);

  const type = getType(env, value);
  if (type !== 6 && type !== 7) {
    return { className, members: [], truncated: false };
  }

  const members = [];
  const seenNames = new Set();
  const same = Memory.alloc(1);
  const lenSlot = Memory.alloc(4);
  let holder = value;
  let seenCount = 0;
  let truncated = false;

  for (let depth = 0; depth <= maxDepth; depth++) {
    const holderType = getType(env, holder);
    if (holderType !== 6 && holderType !== 7) break;
    if (depth > 0 && bindings.strictEquals(env, holder, helpers.rootProto, same) === 0 &&
        same.readU8() !== 0) {
      break;
    }

    const names = helpers.callObject(helpers.getOwnNames, holder);
    if (names !== null && bindings.getArrayLength(env, names, lenSlot) === 0) {
      const count = lenSlot.readU32();
      for (let i = 0; i < count; i++) {
        const keyVal = out(slot => bindings.getElement(env, names, i, slot), 'property name');
        const name = readNapiString(env, keyVal);
        if (seenNames.has(name)) continue;
        if (depth !== 0 && name === 'constructor') continue;
        seenNames.add(name);

        if (seenCount++ < offset) continue;
        if (members.length >= limit || name.length > textBudget) {
          truncated = true;
          break;
        }

        const desc = helpers.callObject(helpers.getOwnDesc, holder, keyVal);
        if (desc === null || getType(env, desc) !== 6) continue;
        textBudget -= name.length;

        const info = descriptorInfo(env, desc, helpers);
        const entry = { name, declaringDepth: depth };
        if (!info.isData) {
          entry.kind = 'accessor';
          entry.getter = info.getter;
          entry.setter = info.setter;
        } else {
          const valType = getType(env, info.value);
          if (valType === 7) {
            entry.kind = 'method';
          } else {
            entry.kind = 'data';
            entry.valueType = valueTypeName(env, info.value, valType);
            if (valType === 1) {
              entry.value = null;
            } else if (valType === 2) {
              const b = Memory.alloc(1);
              if (bindings.readBoolean(env, info.value, b) === 0) entry.value = b.readU8() !== 0;
            } else if (valType === 3) {
              const d = Memory.alloc(8);
              if (bindings.readDouble(env, info.value, d) === 0) entry.value = d.readDouble();
            } else if (valType === 4) {
              const str = safeBoundedString(env, info.value, Math.min(maxStringBytes, textBudget));
              if (!str.truncated && str.totalBytes <= textBudget) {
                entry.value = str.text;
                textBudget -= str.totalBytes;
              } else {
                entry.valueOmitted = true;
              }
            } else if (valType === 9) {
              const text = readBigIntText(env, info.value, maxStringBytes);
              if (text.length <= textBudget) {
                entry.value = text;
                textBudget -= text.length;
              } else {
                entry.valueOmitted = true;
              }
            }
          }
        }
        members.push(entry);
      }
    }
    if (truncated || ownOnly) break;
    const next = helpers.callObject(helpers.getProto, holder);
    if (next === null) break;
    holder = next;
  }

  return { className, members, truncated };
}

// Recursively dump an ArkTS value into a plain JS snapshot without triggering
// getters, handling cycles, BigInt, binary buffers, Dates, and size budgets.
function dumpValue(env, target, options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('dump expects an options object');
  }
  const maxDepth = options.depth !== undefined ? options.depth : 3;
  const maxKeys = options.maxKeys !== undefined ? options.maxKeys : 64;
  const maxItems = options.maxItems !== undefined ? options.maxItems : 64;
  const maxStringBytes = options.maxStringBytes !== undefined ? options.maxStringBytes : 256;
  const stateBudget = { remaining: options.textBudget !== undefined ? options.textBudget : 262144 };

  const helpers = getObjectHelpers(env);
  const eq = Memory.alloc(1);
  const lenSlot = Memory.alloc(4);
  const flag = Memory.alloc(1);
  const visiting = [];

  function walk(val, depth) {
    const type = getType(env, val);
    if (type === 0) return '[undefined]';
    if (type === 1) return null;
    if (type === 2) {
      check(bindings.readBoolean(env, val, flag), 'read bool');
      return flag.readU8() !== 0;
    }
    if (type === 3) {
      const slot = Memory.alloc(8);
      check(bindings.readDouble(env, val, slot), 'read double');
      const d = slot.readDouble();
      if (Number.isNaN(d)) return '[NaN]';
      if (!Number.isFinite(d)) return d < 0 ? '[-Infinity]' : '[Infinity]';
      if (Object.is(d, -0)) return '[-0]';
      return d;
    }
    if (type === 4) {
      const limit = Math.min(maxStringBytes, stateBudget.remaining);
      const str = safeBoundedString(env, val, Math.max(limit, 0));
      stateBudget.remaining = Math.max(0, stateBudget.remaining - str.text.length);
      return str.truncated ? `${str.text}...[truncated:${str.totalBytes}]` : str.text;
    }
    if (type === 5) return '[Symbol]';
    if (type === 9) return readBigIntText(env, val, maxStringBytes);
    if (type === 7) return `[Function:${safeClassName(env, val, helpers)}]`;
    if (type !== 6) return '[Other]';

    for (let i = 0; i < visiting.length; i++) {
      if (bindings.strictEquals(env, visiting[i], val, eq) === 0 && eq.readU8() !== 0) {
        return '[Circular]';
      }
    }

    const binary = probeBinaryValue(env, val);
    if (binary !== null) {
      return {
        $type: binary.name,
        byteLength: binary.byteLength,
        previewHex: hexPreview(binary.data, binary.byteLength, 32)
      };
    }

    if (bindings.isDate !== null && bindings.isDate(env, val, flag) === 0 && flag.readU8() !== 0 &&
        bindings.getDateValue !== null) {
      const msSlot = Memory.alloc(8);
      if (bindings.getDateValue(env, val, msSlot) === 0) {
        const ms = msSlot.readDouble();
        if (Number.isFinite(ms)) return { $type: 'Date', ms, iso: new Date(ms).toISOString() };
      }
      return '[Invalid Date]';
    }

    if (bindings.isPromise(env, val, flag) === 0 && flag.readU8() !== 0) return '[Promise]';

    const isArray = bindings.isArray(env, val, flag) === 0 && flag.readU8() !== 0;
    if (depth >= maxDepth) {
      if (isArray && bindings.getArrayLength(env, val, lenSlot) === 0) {
        return `[Array(${lenSlot.readU32()})]`;
      }
      return `[${safeClassName(env, val, helpers)}]`;
    }

    visiting.push(val);
    try {
      if (isArray) {
        check(bindings.getArrayLength(env, val, lenSlot), 'array length');
        const total = lenSlot.readU32();
        const count = Math.min(total, maxItems);
        const result = [];
        for (let i = 0; i < count; i++) {
          const elem = out(slot => bindings.getElement(env, val, i, slot), 'array elem');
          result.push(walk(elem, depth + 1));
        }
        if (total > count) result.push(`...[+${total - count} items]`);
        return result;
      }

      const result = {};
      const names = helpers.callObject(helpers.getOwnNames, val);
      if (names !== null && bindings.getArrayLength(env, names, lenSlot) === 0) {
        const total = lenSlot.readU32();
        let written = 0;
        for (let i = 0; i < total; i++) {
          if (written >= maxKeys || stateBudget.remaining <= 0) {
            result['...'] = `[+${total - i} keys]`;
            break;
          }
          const keyVal = out(slot => bindings.getElement(env, names, i, slot), 'key');
          const name = readNapiString(env, keyVal);
          const desc = helpers.callObject(helpers.getOwnDesc, val, keyVal);
          if (desc === null || getType(env, desc) !== 6) continue;
          stateBudget.remaining = Math.max(0, stateBudget.remaining - name.length);
          const info = descriptorInfo(env, desc, helpers);
          if (!info.isData) {
            const parts = [];
            if (info.getter) parts.push('get');
            if (info.setter) parts.push('set');
            result[name] = `[Accessor:${parts.join('/') || 'none'}]`;
          } else {
            result[name] = walk(info.value, depth + 1);
          }
          written++;
        }
      }
      return result;
    } finally {
      visiting.pop();
    }
  }

  return walk(toValue(env, target), 0);
}

function classNameOf(env, target) {
  const helpers = getObjectHelpers(env);
  return safeClassName(env, toValue(env, target), helpers);
}

module.exports = { inspectObject, dumpValue, classNameOf };
