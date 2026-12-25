'use strict';

const { snapshot } = require('./memory');

// Runtime discovery of ArkTS modules and record names.
//
// No abc parsing happens here. Module names come from the descriptions the
// runtime keeps for the pandafiles it has loaded; record names come from the
// exported JSPandaFile helper, which returns exactly the normalized OhmUrl
// form that `ark.module` accepts as its path argument.
//
// Layouts are version dependent, so every candidate layout is accepted only
// after invariant checks (hash-table shape, description equality, method
// literal range, decodable record name) instead of trusting raw offsets.

const SYMBOLS = {
  getInstance: '_ZN5panda10ecmascript18JSPandaFileManager11GetInstanceEv',
  getRecordName: '_ZN5panda10ecmascript11JSPandaFile27GetRecordNameWithBundlePackENS_10panda_file4File8EntityIdE',
  getBundleName: '_ZN5panda6JSNApi13GetBundleNameEPNS_10ecmascript6EcmaVME',
  getModuleName: '_ZN5panda6JSNApi13GetModuleNameEPNS_10ecmascript6EcmaVME'
};

const METHOD_LITERAL_SIZE = 32;
const METHOD_ID_OFFSET = 16;
const MAX_METHODS = 1000000;
const MAX_ENTITY_ID = 64 * 1024 * 1024;

// JSPandaFile layouts are identified by the offset of its description string,
// which can be checked by string equality before any runtime call. The
// numMethods / methodLiterals offsets are then verified against the real abc
// file mapping, so an unknown build can never drive the runtime with a wrong
// method id.

const FILE_PROFILES = [
  { desc: 472, count: 456, literals: 464 }, // 7.0, and other builds with desc at 472
  { desc: 488, count: 472, literals: 480 }, // 6.0
  { desc: 496, count: 480, literals: 488 } // reserved for newer layouts
];
const NODE_OFFSET = 40;

function arkModule() {
  try {
    return Process.getModuleByName('libark_jsruntime.so');
  } catch (error) {
    const listed = Process.enumerateModules()
      .find(candidate => candidate.name === 'libark_jsruntime.so');
    if (listed !== undefined) return listed;
    throw error;
  }
}

// libc++ string with an empty allocator: short strings inline, long strings
// with capacity/size/data at +0/+8/+16.
function decodeString(address) {
  const header = snapshot(address, 24);
  const sizeByte = header.readU8();
  if ((sizeByte & 1) !== 0) {
    const length = Math.min(header.add(8).readU32(), 512);
    if (length === 0) return '';
    return snapshot(header.add(16).readPointer(), length).readUtf8String(length);
  }
  const length = sizeByte >> 1;
  if (length > 22) throw new Error('Invalid short string length');
  return header.add(1).readUtf8String(length);
}

function plausibleKey(text) {
  return typeof text === 'string' && text.length >= 3 && text.length <= 512 &&
    text.indexOf('/') !== -1 && !/[\u0000-\u001f]/.test(text);
}

function plausibleRecord(text) {
  return typeof text === 'string' && text.length >= 3 && text.length <= 512 &&
    !/[\u0000-\u001f]/.test(text) &&
    (text.indexOf('&') !== -1 || text.indexOf('/') !== -1);
}

function nodeKey(node) {
  for (const offset of [16, 8]) {
    try {
      const text = decodeString(node.add(offset));
      if (plausibleKey(text)) return text;
    } catch (error) {
      // Try the other layout.
    }
  }
  return null;
}

function findManagerMap(manager) {
  const candidates = [];
  const fields = snapshot(manager, 296);
  for (let offset = 8; offset <= 264; offset += 8) {
    try {
      const bucket = fields.add(offset).readPointer();
      if (bucket.isNull()) continue;
      const count = fields.add(offset + 8).readU64().toNumber();
      const first = fields.add(offset + 16).readPointer();
      if (first.isNull()) continue;
      const size = fields.add(offset + 24).readU64().toNumber();
      if (!(count >= 8 && count <= 1 << 20) || size > count) continue;
      const key = nodeKey(first);
      if (key === null) continue;
      candidates.push({ map: manager.add(offset), count, size, first });
    } catch (error) {
      // Not the container.
    }
  }
  if (candidates.length !== 1) {
    throw new Error(`Unable to locate the pandafile registry (${candidates.length} candidates)`);
  }
  return candidates[0];
}

function forEachNode(map, callback) {
  let node = map.first;
  for (let i = 0; i < map.count && !node.isNull(); i++) {
    const next = snapshot(node, Process.pointerSize).readPointer();
    const key = nodeKey(node);
    if (key !== null && callback(node, key) === false) return;
    node = next;
  }
}

// Symbol resolution is expensive on OHOS. Keep addresses only for the
// current module lifetime; records and other runtime values remain uncached.
const resolvedExports = new Map();
let exportObserver = null;

function clearExportCache() {
  if (exportObserver !== null) {
    exportObserver.detach();
    exportObserver = null;
  }
  resolvedExports.clear();
}

function getExport(lib, name) {
  if (exportObserver === null) {
    exportObserver = Process.attachModuleObserver({
      onRemoved(module) {
        resolvedExports.delete(module.base.toString());
      }
    });
  }
  const key = lib.base.toString();
  let entry = resolvedExports.get(key);
  if (entry === undefined || entry.path !== lib.path || entry.size !== lib.size) {
    entry = { path: lib.path, size: lib.size, addresses: new Map() };
    resolvedExports.set(key, entry);
  }
  if (entry.addresses.has(name)) return entry.addresses.get(name);
  const address = lib.getExportByName(name);
  if (address === null) throw new Error(`Missing runtime export: ${name}`);
  entry.addresses.set(name, address);
  return address;
}

function getInstance() {
  const lib = arkModule();
  const instance = new NativeFunction(getExport(lib, SYMBOLS.getInstance), 'pointer', []);
  const manager = instance();
  if (manager.isNull()) throw new Error('PandaFileManager is not available');
  return { lib, manager, map: findManagerMap(manager) };
}

// The abc file is mapped from disk, so its PANDA header gives the exact range
// the method literal table has to live in.
function pandaFileRange(jspf) {
  const file = snapshot(jspf, Process.pointerSize).readPointer();
  const fields = snapshot(file, 0x108);
  for (let offset = 0; offset <= 0x100; offset += 8) {
    try {
      const base = fields.add(offset).readPointer();
      if (base.isNull()) continue;
      const header = snapshot(base, 24);
      if (header.readU32() === 0x444e4150) {
        const size = header.add(16).readU32();
        if (size !== 0) return { base, size };
      }
    } catch (error) {
      // This candidate does not point to a PANDA header.
    }
  }
  return null;
}

function readMethodId(literals, index) {
  const info = literals.add(index * METHOD_LITERAL_SIZE + METHOD_ID_OFFSET);
  const low = info.readU32();
  const high = info.add(4).readU32();
  return ((high & 0xFFFF) * 0x10000) + (low >>> 16);
}

// `napi_load_module_with_info` accepts the source form on both tested builds,
// while the normalized "&path&" form is only accepted by 7.0.
function loadableName(name) {
  if (name.length > 2 && name[0] === '&' && name[name.length - 1] === '&') {
    return name.slice(1, -1);
  }
  return name;
}

function recordNames(jspf, count, literals, readName) {
  const names = [];
  const seen = new Set();
  for (let i = 0; i < Math.min(count, 20000); i++) {
    let id;
    try {
      id = readMethodId(literals, i);
    } catch (error) {
      continue;
    }
    if (id === 0 || id > MAX_ENTITY_ID) continue;
    try {
      const name = loadableName(readName(jspf, id));
      if (plausibleRecord(name) && !seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    } catch (error) {
      // Skip method ids the runtime cannot resolve.
    }
  }
  return names;
}

// A node may expose both the JSPandaFile and its shared_ptr control block. The
// description string and the method literal table are used to tell them apart
// before any runtime call happens.
function discoverPandaFile(node, key, getRecordName) {
  for (const profile of FILE_PROFILES) {
    let jspf;
    let count;
    let literals;
    let fileSize;
    try {
      const nodeFields = snapshot(node, NODE_OFFSET + Process.pointerSize);
      jspf = nodeFields.add(NODE_OFFSET).readPointer();
      const fields = snapshot(jspf, 520);
      if (decodeString(fields.add(profile.desc)) !== key) continue;
      count = fields.add(profile.count).readU32();
      if (count < 1 || count > MAX_METHODS) continue;
      literals = fields.add(profile.literals).readPointer();
      literals = snapshot(literals, Math.min(count, 20000) * METHOD_LITERAL_SIZE);
      const pandaFile = pandaFileRange(jspf);
      if (pandaFile === null) continue;
      if (pandaFile.size < count * METHOD_LITERAL_SIZE) continue;
      fileSize = pandaFile.size;
    } catch (error) {
      continue;
    }
    let valid = true;
    for (let i = 0; i < Math.min(count, 64); i++) {
      let id;
      try {
        id = readMethodId(literals, i);
      } catch (error) {
        valid = false;
        break;
      }
      if (id === 0 || id >= fileSize) {
        valid = false;
        break;
      }
    }
    if (!valid) continue;
    if (recordNames(jspf, Math.min(count, 64), literals, getRecordName).length < 2) continue;
    return { jspf, count, literals, names: recordNames(jspf, count, literals, getRecordName) };
  }
  return null;
}

// Functions returning a libc++ string use an indirect return slot. On x86_64
// that slot is the first argument; on AArch64 it is passed in x8, which Frida
// cannot express directly, so a tiny trampoline moves it into place.
//
// The call happens in this frame on purpose: building a NativeFunction here and
// invoking it from a returned closure faults on the OHOS gadget, so this helper
// performs the call itself.
function callString(lib, symbol, argTypes, arg0, arg1) {
  const target = getExport(lib, symbol);
  if (Process.arch === 'x86_64' || Process.arch === 'x64') {
    const dest = Memory.alloc(64);
    const fn = new NativeFunction(target, 'pointer', ['pointer'].concat(argTypes));
    if (arg1 === undefined) fn(dest, arg0); else fn(dest, arg0, arg1);
    return decodeString(dest);
  }
  if (Process.arch === 'arm64') {
    // libc++ strings come back through the indirect result register x8. The
    // trampoline sets x8 and branches to the real function; the page is
    // written while still RW and only then made executable, which the gadget
    // handles through the OHOS JITFORT window.
    const pageSize = Process.pageSize;
    const stub = Memory.alloc(pageSize);
    const dest = Memory.alloc(64);
    stub.writeU32(0x58000088); // ldr x8, [pc, #16]  -> dest
    stub.add(4).writeU32(0x580000b0); // ldr x16, [pc, #20] -> target
    stub.add(8).writeU32(0xd61f0200); // br x16
    stub.add(12).writeU32(0xd503201f); // nop
    stub.add(16).writePointer(dest);
    stub.add(24).writePointer(target);
    Memory.protect(stub, pageSize, 'r-x');
    const fn = new NativeFunction(stub, 'pointer', argTypes);
    if (arg1 === undefined) fn(arg0); else fn(arg0, arg1);
    return decodeString(dest);
  }
  throw new Error(`String-returning runtime calls are not supported on ${Process.arch}`);
}

function currentBundleName(vm) {
  const lib = arkModule();
  return callString(lib, SYMBOLS.getBundleName, ['pointer'], vm);
}

function currentModuleName(vm) {
  const lib = arkModule();
  return callString(lib, SYMBOLS.getModuleName, ['pointer'], vm);
}

function modules(vm) {
  const registry = getInstance();
  const result = [];
  const seen = new Set();
  forEachNode(registry.map, (node, key) => {
    const match = /\/data\/storage\/el1\/bundle\/([^/]+)\/ets\/modules\.abc$/.exec(key);
    if (match === null || seen.has(match[1])) return;
    seen.add(match[1]);
    result.push(match[1]);
  });
  if (vm !== undefined && vm !== null) {
    try {
      const current = currentModuleName(vm);
      if (typeof current === 'string' && current.length !== 0 && !seen.has(current)) {
        result.push(current);
      }
    } catch (error) {
      // The current module name is a bonus, not a requirement.
    }
  }
  return result;
}

function records(vm, moduleName) {
  let target = moduleName;
  if (target === undefined || target === null) {
    target = currentModuleName(vm);
  } else {
    target = String(target);
    const slash = target.indexOf('/');
    if (slash !== -1) target = target.slice(slash + 1);
  }
  if (typeof target !== 'string' || target.length === 0) return [];
  const suffix = `/${target}/ets/modules.abc`;
  const registry = getInstance();
  const readName = (file, id) => callString(registry.lib, SYMBOLS.getRecordName,
    ['pointer', 'uint32'], file, id);
  let found = null;
  forEachNode(registry.map, (node, key) => {
    if (key.indexOf(suffix) === -1) return;
    found = { node, key };
    return false;
  });
  if (found === null) return [];
  const discovered = discoverPandaFile(found.node, found.key, readName);
  if (discovered === null) {
    throw new Error('Record enumeration is not supported on this runtime build ' +
      '(layout invariants not met)');
  }
  if (discovered === null) {
    throw new Error(`Unable to enumerate records of module ${target}`);
  }
  return discovered.names;
}

module.exports = {
  arkModule,
  currentBundleName,
  currentModuleName,
  modules,
  records,
  decodeString,
  clearExportCache
};