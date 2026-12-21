"use strict";

const { bindings } = require('./native');
const { out } = require('./errors');
const { fromValue } = require('./values');

// System traces use bare hex addresses; fallback traces include the 0x prefix.
const RAW_FRAME = /^#(\d+)\s+pc\s+(?:0x)?([0-9a-fA-F]+)\s+(\S+)/;
const JS_FRAME = /^(?:#(\d+)\s+)?at\s+(.+?)\s+\((.+):(\d+):(\d+)\)\s*$/;

const ASYNC_STACK_MODULES = ['libasync_stack.z.so', 'libasync_stack.so'];
const UNWINDER_MODULES = ['libunwinder.z.so', 'libunwinder.so'];

function findModule(names) {
  for (const name of names) {
    try {
      return Process.getModuleByName(name);
    } catch (error) {
    }
  }
  return null;
}

// On arm64 a std::string return value is passed in x8, which NativeFunction
// cannot set. This stub tail-calls the real function with x8 = result pointer:
//   mov x8, x1 ; br x2
let sretStub = null;
let sretCode = null;
function callFormatter(formatAddress, out, frames) {
  if (Process.arch !== 'arm64') {
    new NativeFunction(formatAddress, 'void', ['pointer', 'pointer'])(out, frames);
    return;
  }
  if (sretStub === null) {
    // Keep the allocation alive across threads so GC cannot reclaim the stub.
    const code = sretCode = Memory.alloc(Process.pageSize);
    Memory.patchCode(code, 8, writable => {
      writable.writeByteArray([0xE8, 0x03, 0x01, 0xAA, 0x40, 0x00, 0x1F, 0xD6]);
    });
    sretStub = new NativeFunction(code, 'void',
      ['pointer', 'pointer', 'pointer']);
  }
  sretStub(frames, out, formatAddress);
}

// libc++ string: long strings keep capacity at 0, size at 8, data at 16;
// short strings keep size >> 1 at 0 and data at 1.
function readStdString(buffer) {
  const first = buffer.readU8();
  if ((first & 1) !== 0) {
    const size = buffer.add(8).readU64().toNumber();
    return buffer.add(16).readPointer().readUtf8String(size);
  }
  return buffer.add(1).readUtf8String(first >> 1);
}

function parseFrames(text) {
  const frames = [];
  // Error.stack omits frame numbers. Unwinder output can interleave native
  // and ArkTS frames, so parse each line instead of returning after native PCs.
  for (const line of text.split('\n')) {
    let match = RAW_FRAME.exec(line.trim());
    if (match !== null) {
      frames.push({
        index: Number(match[1]),
        pc: '0x' + match[2].toLowerCase(),
        module: match[3].replace(/\([0-9a-fA-F]+\)$/, '')
      });
      continue;
    }
    match = JS_FRAME.exec(line.trim());
    if (match !== null) {
      frames.push({
        index: match[1] === undefined ? frames.length : Number(match[1]),
        function: match[2],
        file: match[3],
        line: Number(match[4]),
        column: Number(match[5])
      });
    }
  }
  return frames;
}

// Build an Error in the target realm. Its stack is the only stack the runtime
// exposes to napi callbacks; release builds without source maps fall back to
// raw native PCs.
function raw(env) {
  const global = out(slot => bindings.getGlobal(env, slot), 'get global object');
  const ctor = out(slot => bindings.getProperty(env, global,
    Memory.allocUtf8String('Error'), slot), 'get Error');
  const instance = out(slot => bindings.newInstance(env, ctor, 0, ptr(0), slot),
    'construct Error');
  const stack = out(slot => bindings.getProperty(env, instance,
    Memory.allocUtf8String('stack'), slot), 'get Error.stack');
  const text = String(fromValue(env, stack));
  return { mode: 'raw', text, frames: parseFrames(text) };
}

// Crash-log style synchronous stack of the current thread.
// Unwind the current thread in-process and let the library format its frames.
// The fp-unwind variant only works on x86_64; on arm64 the frame-pointer walk
// returns no frames while the default walk does.
function unwindText(errors) {
  const module = findModule(UNWINDER_MODULES);
  if (module === null) {
    errors.push('unwinder: module not found');
    return '';
  }
  try {
    const ctor = new NativeFunction(module.getExportByName(
      '_ZN4OHOS9HiviewDFX8UnwinderC1Eb'), 'void', ['pointer', 'bool']);
    const enableJsvm = new NativeFunction(module.getExportByName(
      '_ZN4OHOS9HiviewDFX8Unwinder15EnableJsvmstackEb'), 'void', ['pointer', 'bool']);
    const enableSymbols = new NativeFunction(module.getExportByName(
      '_ZN4OHOS9HiviewDFX8Unwinder23EnableParseNativeSymbolEb'), 'void', ['pointer', 'bool']);
    const unwindLocal = new NativeFunction(module.getExportByName(
      '_ZN4OHOS9HiviewDFX8Unwinder11UnwindLocalEbbmmb'),
      'bool', ['pointer', 'bool', 'bool', 'ulong', 'ulong', 'bool']);
    const getFrames = new NativeFunction(module.getExportByName(
      '_ZNK4OHOS9HiviewDFX8Unwinder9GetFramesEv'), 'pointer', ['pointer']);

    const self = Memory.alloc(0x1000);
    self.writeByteArray(new Uint8Array(0x1000));
    ctor(self, 1);
    enableJsvm(self, 1);
    enableSymbols(self, 1);
    const fpUnwind = Process.arch !== 'arm64';
    if (!unwindLocal(self, 0, fpUnwind ? 1 : 0, 256, 1, 1)) {
      errors.push('unwinder: UnwindLocal returned false');
      return '';
    }

    const result = Memory.alloc(32);
    result.writeByteArray(new Uint8Array(32));
    callFormatter(module.getExportByName(
      '_ZN4OHOS9HiviewDFX17DfxFrameFormatter12GetFramesStrERKNSt3__h6vectorINS0_8DfxFrameENS2_9allocatorIS4_EEEE'),
      result, getFrames(self));
    const text = readStdString(result);
    if (text === '') errors.push('unwinder: formatter returned an empty stack');
    return text;
  } catch (error) {
    errors.push('unwinder: ' + String(error));
    return '';
  }
}

function asyncPcs() {
  const module = findModule(ASYNC_STACK_MODULES);
  if (module === null) return null;
  let getIdName = null;
  for (const name of ['DfxGetSubmitterStackId', 'GetStackId']) {
    if (module.findExportByName(name) !== null) {
      getIdName = name;
      break;
    }
  }
  if (getIdName === null) return null;

  try {
    const getStackId = new NativeFunction(module.getExportByName(getIdName),
      'uint64', []);
    const instance = new NativeFunction(module.getExportByName(
      '_ZN4OHOS9HiviewDFX16UniqueStackTable8InstanceEv'), 'pointer', []);
    const getPcs = new NativeFunction(module.getExportByName(
      '_ZN4OHOS9HiviewDFX16UniqueStackTable15GetPcsByStackIdENS0_7StackIdERNSt3__h6vectorImNS3_9allocatorImEEEE'),
      'bool', ['pointer', 'uint64', 'pointer']);

    const id = getStackId();
    if (id.toNumber() === 0) return null;
    const table = instance();
    if (table.isNull()) return null;

    const vector = Memory.alloc(24);
    vector.writeByteArray(new Uint8Array(24));
    if (!getPcs(table, id, vector)) return null;

    const begin = vector.readPointer();
    const end = vector.add(8).readPointer();
    if (begin.isNull() || end.isNull()) return null;
    const count = end.sub(begin).toInt32() / Process.pointerSize;
    if (count <= 0 || count > 256) return null;
    const pcs = [];
    for (let i = 0; i < count; i++) {
      pcs.push(begin.add(i * Process.pointerSize).readPointer());
    }
    return pcs;
  } catch (error) {
    return null;
  }
}

function mallocOf(size) {
  const libc = Process.enumerateModules().find(candidate =>
    candidate.name.indexOf('ld-musl') === 0);
  if (libc === undefined) return null;
  return new NativeFunction(libc.getExportByName('malloc'), 'pointer', ['ulong'])(size);
}

// The async stack only exists when the current work was submitted by a task
// that recorded a submitter stack id; extend the synchronous dump with it.
function asyncText() {
  const pcs = asyncPcs();
  if (pcs === null) return '';
  const module = findModule(UNWINDER_MODULES);
  if (module !== null) {
    try {
      const ctor = new NativeFunction(module.getExportByName(
        '_ZN4OHOS9HiviewDFX8UnwinderC1Eb'), 'void', ['pointer', 'bool']);
      const enableJsvm = new NativeFunction(module.getExportByName(
        '_ZN4OHOS9HiviewDFX8Unwinder15EnableJsvmstackEb'), 'void', ['pointer', 'bool']);
      const enableSymbols = new NativeFunction(module.getExportByName(
        '_ZN4OHOS9HiviewDFX8Unwinder23EnableParseNativeSymbolEb'), 'void', ['pointer', 'bool']);
      const getFramesByPcs = new NativeFunction(module.getExportByName(
        '_ZN4OHOS9HiviewDFX8Unwinder14GetFramesByPcsERNSt3__h6vectorINS0_8DfxFrameENS2_9allocatorIS4_EEEENS3_ImNS5_ImEEEE'),
        'void', ['pointer', 'pointer', 'pointer']);
      const formatAddress = module.getExportByName(
        '_ZN4OHOS9HiviewDFX17DfxFrameFormatter12GetFramesStrERKNSt3__h6vectorINS0_8DfxFrameENS2_9allocatorIS4_EEEE');

      const self = Memory.alloc(0x1000);
      self.writeByteArray(new Uint8Array(0x1000));
      ctor(self, 1);
      enableJsvm(self, 1);
      enableSymbols(self, 1);

      const array = mallocOf(pcs.length * Process.pointerSize);
      if (array === null) return '';
      pcs.forEach((pc, index) => array.add(index * Process.pointerSize).writePointer(pc));
      const vector = Memory.alloc(24);
      vector.writePointer(array);
      vector.add(8).writePointer(array.add(pcs.length * Process.pointerSize));
      vector.add(16).writePointer(array.add(pcs.length * Process.pointerSize));

      const frames = Memory.alloc(24);
      frames.writeByteArray(new Uint8Array(24));
      getFramesByPcs(self, frames, vector);

      const result = Memory.alloc(32);
      result.writeByteArray(new Uint8Array(32));
      callFormatter(formatAddress, result, frames);
      return readStdString(result);
    } catch (error) {
    }
  }

  return pcs.map((pc, index) => {
    const owner = Process.findModuleByAddress(pc);
    return `#${String(index).padStart(2, '0')} pc ${pc.toString()}` +
      (owner === null ? '' : ` ${owner.name}+${pc.sub(owner.base).toString()}`);
  }).join('\n');
}

function errorFrames(trace) {
  const pcs = [];
  for (const frame of trace.frames) {
    if (frame.pc === undefined || frame.module === undefined) continue;
    const name = frame.module.substring(frame.module.lastIndexOf('/') + 1);
    let module = null;
    try {
      module = Process.findModuleByName(name);
    } catch (error) {
      module = null;
    }
    if (module === null) continue;
    pcs.push(module.base.add(parseInt(frame.pc, 16)));
  }
  return pcs;
}

function symbols(env) {
  const errors = [];
  const sync = unwindText(errors);
  let source = 'unwinder';
  let text = sync;
  const lines = sync.trim().split('\n');
  const last = lines[lines.length - 1] || '';
  if (sync === '' || last.indexOf('/system/bin/appspawn') === -1) {
    const extra = asyncText();
    if (extra !== '') {
      text = sync === '' ? extra : sync + '\n' + extra;
      source = sync === '' ? 'async' : source + '+async';
    }
  }

  if (text === '' && env !== null && env !== undefined) {
    try {
      const trace = raw(env);
      const pcs = errorFrames(trace);
      text = pcs.map((pc, index) => {
        const module = Process.findModuleByAddress(pc);
        return `#${String(index).padStart(2, '0')} pc ${pc.toString()}` +
          (module === null ? '' : ` ${module.name}+${pc.sub(module.base).toString()}`);
      }).join('\n');
      // A source-mapped ArkTS stack has no native PCs to resolve. Keep its
      // original text instead of reporting a successful but empty fallback.
      if (text === '') text = trace.text;
      source = 'error';
    } catch (error) {
      errors.push('error: ' + String(error));
      text = '';
    }
  }

  const result = { mode: 'symbols', source, text, frames: parseFrames(text) };
  if (errors.length !== 0) result.errors = errors;
  return result;
}

module.exports = { raw, symbols };
