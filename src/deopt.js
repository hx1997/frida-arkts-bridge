'use strict';

// Method level deopt.
//
// An AOT-compiled method keeps an interpreter bridge in the JSThread. The
// runtime itself uses it when compiled code has to fall back; a deopt clears
// the Method AOT flags and points the entry at that bridge.
//
// The addresses are internal symbols that are not exported, so they are found
// by scanning the loaded runtime for the machine code of the three functions
// involved. The patterns below were taken from the 6.0 and 7.0 x86_64 builds,
// where the functions are byte-identical apart from relative displacements.
// The JSThread slot that holds the bridge is validated by requiring the value
// to point into the runtime's stub.an, so an unknown build fails loudly
// instead of corrupting the method.

const { bindings } = require('./native');

const SIGNATURES = {
  // JSThread::GetCurrent
  getThread: '50 48 8d 3d ?? ?? ?? ?? e8 ?? ?? ?? ?? 48 8b 00 59 c3',
  // Method::ClearAOTStatusWhenDeopt(uintptr_t)
  clearAot: '48 b8 ff ff ff ff ff ff ff df 48 21 47 10 48 b8 ' +
    'ff ff ff ff ff ff ff 7f 48 21 47 10 48 89 77 20 c3',
  // JSFunctionBase::ClearCompiledCodeFlags
  clearFlags: '80 67 34 fc c3'
};

// JSThread::GetRTInterface slots observed on the two runtimes.
const BRIDGE_SLOTS = [896, 884];

const METHOD_CALL_FIELD = 16;
const AOT_BIT = 61;
const FAST_CALL_BIT = 63;

let resolved = null;

function inStub(address) {
  const range = Process.findRangeByAddress(address);
  if (range === null || range.file === null) return false;
  return range.protection.indexOf('x') !== -1 && range.file.path.indexOf('stub.an') !== -1;
}

function executeRanges(module) {
  const start = module.base;
  const end = module.base.add(module.size);
  return Process.enumerateRanges('r-x').filter(range =>
    range.base.compare(start) >= 0 && range.base.compare(end) < 0);
}

function findSignature(module, pattern) {
  for (const range of executeRanges(module)) {
    const matches = Memory.scanSync(range.base, range.size, pattern);
    if (matches.length !== 0) return matches[0].address;
  }
  return null;
}

function tryModule(module) {
  const addresses = {};
  for (const [name, pattern] of Object.entries(SIGNATURES)) {
    const address = findSignature(module, pattern);
    if (address === null) return null;
    addresses[name] = address;
  }
  let thread = null;
  try {
    const getThread = new NativeFunction(addresses.getThread, 'pointer', []);
    thread = getThread();
  } catch (error) {
    return null;
  }
  if (thread === null || thread.isNull() || Process.findRangeByAddress(thread) === null) {
    return null;
  }
  for (const slot of BRIDGE_SLOTS) {
    let entry = null;
    try {
      entry = thread.add(slot * Process.pointerSize).readPointer();
    } catch (error) {
      continue;
    }
    if (!inStub(entry)) continue;
    return {
      module: module.name,
      base: module.base,
      slot,
      getThread: addresses.getThread,
      clearAot: addresses.clearAot,
      clearFlags: addresses.clearFlags
    };
  }
  return null;
}

function runtime() {
  if (resolved !== null) return resolved;
  for (const module of Process.enumerateModules()) {
    if (module.name !== 'libark_jsruntime.so') continue;
    const found = tryModule(module);
    if (found !== null) {
      resolved = found;
      return resolved;
    }
  }
  throw new Error('deopt is not supported on this runtime ' +
    '(no matching libark_jsruntime.so)');
}

// Clear the method AOT state and hand its entry back to the interpreter.
// `layout` is the JSFunction layout discovered by the layout module.
function deopt(layout) {
  const method = layout.object.add(layout.methodOffset).readPointer();
  const field = method.add(METHOD_CALL_FIELD).readU64();
  if (field.shr(AOT_BIT).and(1).toNumber() === 0) return false;
  const fast = field.shr(FAST_CALL_BIT).and(1).toNumber() === 1;

  const info = runtime();
  const getThread = new NativeFunction(info.getThread, 'pointer', []);
  const clearAot = new NativeFunction(info.clearAot, 'void', ['pointer', 'pointer']);
  const clearFlags = new NativeFunction(info.clearFlags, 'void', ['pointer']);

  const thread = getThread();
  if (thread.isNull()) throw new Error('deopt: no current thread');
  const slot = info.slot * Process.pointerSize +
    (fast ? Process.pointerSize : 0);
  const entry = thread.add(slot).readPointer();
  if (!inStub(entry)) throw new Error('deopt: interpreter bridge not found');

  clearAot(method, entry);
  layout.object.add(layout.methodOffset + Process.pointerSize).writePointer(entry);
  clearFlags(layout.object);
  return true;
}

module.exports = { deopt, runtime, SIGNATURES, BRIDGE_SLOTS };