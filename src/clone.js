'use strict';

const { bindings } = require('./native');
const { snapshot } = require('./memory');
const { copyWords } = require('./layout');

const CLONE_SYMBOL = '_ZN5panda10ecmascript13ObjectFactory15CloneJSFunctionENS0_8JSHandleINS0_10JSFunctionEEE';
let cloneNative = null;
let methodForKind = null;

function factoryFor(vm) {
  // ObjectFactory stores thread, two GC flags, VM and heap. The VM stores
  // heap immediately before factory. Validate both links before using it.
  const bytes = vm.readVolatile(4096);
  const fields = Memory.alloc(bytes.byteLength);
  fields.writeByteArray(bytes);
  const matches = [];
  for (let offset = 8; offset + 8 <= bytes.byteLength; offset += 8) {
    const address = fields.add(offset).readPointer();
    if (address.isNull() || !address.and(7).isNull()) continue;
    try {
      const factory = snapshot(address, 32);
      if (factory.add(16).readPointer().equals(vm) &&
          factory.add(24).readPointer().equals(fields.add(offset - 8).readPointer())) {
        matches.push(address);
      }
    } catch (error) {
      // Other VM fields are not ObjectFactory pointers.
    }
  }
  if (matches.length !== 1) throw new Error('Unable to identify the runtime object factory');
  return matches[0];
}

function cloneFunction(vm, value, minimumSize) {
  if (cloneNative === null) {
    const symbol = bindings.ark.enumerateSymbols().find(symbol => symbol.name === CLONE_SYMBOL);
    if (symbol === undefined) throw new Error('Runtime function cloning is unavailable');
    cloneNative = new NativeFunction(symbol.address, 'pointer', ['pointer', 'pointer']);
  }
  const clone = cloneNative(factoryFor(vm), value);
  // CloneJSFunction allocates using the source HClass, including the full
  // JSFunction tail and inline properties. A NAPI wrapper may be smaller.
  const source = value.readPointer();
  const hclass = snapshot(source, 8).readPointer();
  const header = snapshot(hclass, 16);
  const size = ((header.add(12).readU32() >>> 15) & 0x7fff) * 8;
  if (size < minimumSize || size > 4096) throw new Error('Unsupported function object size');
  copyWords(clone.readPointer(), source, size);
  return clone;
}

function nativeMethod(vm, kind) {
  if (methodForKind === null) {
    const name = '_ZN5panda10ecmascript13ObjectFactory34GetReadOnlyMethodForNativeFunctionENS0_12FunctionKindE';
    const symbol = bindings.ark.enumerateSymbols().find(symbol => symbol.name === name);
    if (symbol === undefined) throw new Error('Native constructor method lookup is unavailable');
    methodForKind = new NativeFunction(symbol.address, 'pointer', ['pointer', 'uint8']);
  }
  return methodForKind(factoryFor(vm), kind);
}

module.exports = { cloneFunction, nativeMethod };
