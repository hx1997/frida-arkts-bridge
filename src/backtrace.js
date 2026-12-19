"use strict";

const { bindings } = require('./native');
const { out } = require('./errors');
const { fromValue } = require('./values');

const RAW_FRAME = /#(\d+)\s+pc\s+([0-9a-fA-F]+)\s+(\S+)/g;
const JS_FRAME = /#(\d+)\s+at\s+(.+?)\s+\((.+?):(\d+):(\d+)\)/g;

function parseRaw(text) {
  const frames = [];
  let match;
  RAW_FRAME.lastIndex = 0;
  while ((match = RAW_FRAME.exec(text)) !== null) {
    frames.push({
      index: Number(match[1]),
      pc: '0x' + match[2].toLowerCase(),
      module: match[3]
    });
  }
  if (frames.length !== 0) return frames;

  JS_FRAME.lastIndex = 0;
  while ((match = JS_FRAME.exec(text)) !== null) {
    frames.push({
      index: Number(match[1]),
      function: match[2],
      file: match[3],
      line: Number(match[4]),
      column: Number(match[5])
    });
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
  return { mode: 'raw', text, frames: parseRaw(text) };
}

function findModule(names) {
  for (const name of names) {
    try {
      return Process.getModuleByName(name);
    } catch (error) {
    }
  }
  return null;
}

// The async stack table only has an entry when the current work was submitted
// by a task that recorded its submitter stack id; otherwise it yields nothing
// and the native backtrace is the best available source.
function asyncPcs() {
  const module = findModule(['libasync_stack.z.so', 'libasync_stack.so']);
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

function symbols() {
  const async = asyncPcs();
  const source = async === null ? 'native' : 'async';
  const pcs = async === null ?
    Thread.backtrace(null, Backtracer.FUZZY).slice(0, 64) : async;
  const frames = pcs.map((pc, index) => {
    const module = Process.findModuleByAddress(pc);
    let symbol = null;
    try {
      symbol = DebugSymbol.fromAddress(pc);
    } catch (error) {
      symbol = null;
    }
    return {
      index,
      pc: pc.toString(),
      module: module === null ? null : module.name,
      offset: module === null ? null : pc.sub(module.base).toString(),
      symbol: symbol === null || symbol.name === null ? null : symbol.name,
      symbolOffset: symbol === null ? null : symbol.offset
    };
  });
  const text = frames.map(frame => {
    const location = frame.module === null ? '[unknown]' :
      `${frame.module}+${frame.offset}`;
    return `#${String(frame.index).padStart(2, '0')} ${frame.pc} ${location}` +
      (frame.symbol === null ? '' : ` ${frame.symbol}`);
  }).join('\n');
  return { mode: 'symbols', source, text, frames };
}

module.exports = { raw, symbols };
