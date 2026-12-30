'use strict';

// Live heap instance enumeration (`ark.choose`).
//
// Uses the runtime's own DFXJSNApi::DumpHeapSnapshot in synchronous binary
// rawheap mode (LEVEL_V1) to obtain the complete set of GC-reachable live
// object addresses across all spaces (including Young/Old/NonMovable/Huge and
// SharedHeap, and compatible with both legacy GC and CMC-GC). Each candidate
// address is promoted back through ArkNativeEngine::ArkValueToNapiValue and
// matched either by prototype-chain constructor name (`ark.choose(className,
// callbacks)`) or by a module-exported constructor via napi_instanceof / exact
// prototype match (`ark.choose(path, name, callbacks)`), then wrapped in a
// normal scoped ArkReference.

const state = require('./state');
const { bindings, utf8Length } = require('./native');
const { check, out } = require('./errors');
const { trackInScope, ArkReference } = require('./values');
const { wrapReference } = require('./wrap');

const DUMP_FORMAT_BINARY = 1;
const RAWHEAP_CROP_LEVEL_V1 = 0;

// DumpSnapShotOption layout differs by one 4-byte field (`nativeAddrToNodeIdMap`
// at +8) introduced alongside DFXJSNApi::GetHandleNodeIdMap.
const OPT_IS_FULL_GC_OFFSET = bindings.hasHandleNodeIdMap ? 12 : 7;
const OPT_IS_SYNC_OFFSET = bindings.hasHandleNodeIdMap ? 14 : 9;

// Close and reopen an inner napi_handle_scope every BATCH_SIZE candidates so
// iterating large heaps keeps local handle memory O(1).
const BATCH_SIZE = 256;
const MAX_PROTO_DEPTH = 32;
const NAME_BUF_SIZE = 256;

// POSIX open flags on Linux (x86_64 and aarch64 share identical values).
const O_RDONLY = 0;
const O_CREAT_RDWR_TRUNC = 0x242; // O_CREAT | O_RDWR | O_TRUNC
const SEEK_END = 2;

let posix = null;
let tempSequence = 0;

function getPosix() {
  if (posix !== null) return posix;
  const resolve = (name, ret, args) => {
    const addr = Module.findGlobalExportByName(name);
    if (addr === null) throw new Error(`ark.choose requires libc symbol ${name}`);
    return new NativeFunction(addr, ret, args);
  };
  posix = {
    open: resolve('open', 'int', ['pointer', 'int', 'int']),
    close: resolve('close', 'int', ['int']),
    lseek: resolve('lseek', 'int64', ['int', 'int64', 'int']),
    pread: resolve('pread', 'int64', ['int', 'pointer', 'ulong', 'int64']),
    unlink: resolve('unlink', 'int', ['pointer'])
  };
  return posix;
}

// Construct a libc++ std::__h::basic_string<char> (ABI v1, little-endian 64-bit).
function makeStdString(text) {
  const bytes = Memory.allocUtf8String(text);
  let len = 0;
  while (bytes.add(len).readU8() !== 0) len++;
  const storage = Memory.alloc(24);
  let heapBuf = null;
  if (len <= 22) {
    storage.writeU8(len << 1);
    Memory.copy(storage.add(1), bytes, len + 1);
  } else {
    const cap = (len + 16) & ~15;
    heapBuf = Memory.alloc(cap);
    Memory.copy(heapBuf, bytes, len + 1);
    storage.writeU64(uint64(cap).or(1));
    storage.add(8).writeU64(len);
    storage.add(16).writePointer(heapBuf);
  }
  return { storage, heapBuf };
}

function createTempRawHeapFile(io) {
  const suffix = `.ark_choose_${Process.id}_${++tempSequence}.rawheap`;
  const candidates = [
    `/data/storage/el2/base/cache/${suffix}`,
    `/data/local/tmp/${suffix}`
  ];
  for (const path of candidates) {
    const pathPtr = Memory.allocUtf8String(path);
    const fd = io.open(pathPtr, O_CREAT_RDWR_TRUNC, 0o600);
    if (fd >= 0) {
      io.close(fd);
      return { path, pathPtr };
    }
  }
  throw new Error('ark.choose: unable to create temporary rawheap file in sandbox cache');
}

function readExact(io, fd, buf, length, offset) {
  let done = 0;
  while (done < length) {
    const n = io.pread(fd, buf.add(done), length - done, int64(offset + done)).toNumber();
    if (n <= 0) throw new Error(`ark.choose: short read (${done}/${length} bytes)`);
    done += n;
  }
}

function dumpLiveObjectTable(vm, gc) {
  if (bindings.setRawHeapCropLevel === null ||
      bindings.dumpHeapSnapshotToPath === null ||
      bindings.arkValueToNapiValue === null) {
    throw new Error('ark.choose is not supported on this runtime build');
  }

  const io = getPosix();
  const temp = createTempRawHeapFile(io);
  let readFd = -1;
  try {
    const pathStr = makeStdString(temp.path);
    const emptyCb = Memory.alloc(64);
    const opt = Memory.alloc(128);
    opt.writeS32(DUMP_FORMAT_BINARY);
    opt.add(4).writeU8(1); // isVmMode = true
    opt.add(OPT_IS_FULL_GC_OFFSET).writeU8(gc ? 1 : 0);
    opt.add(OPT_IS_SYNC_OFFSET).writeU8(1); // synchronous in-process dump

    bindings.setRawHeapCropLevel(RAWHEAP_CROP_LEVEL_V1);
    bindings.dumpHeapSnapshotToPath(vm, pathStr.storage, opt, emptyCb);

    readFd = io.open(temp.pathPtr, O_RDONLY, 0);
    if (readFd < 0) throw new Error('ark.choose: failed to open rawheap output');

    const totalSize = io.lseek(readFd, int64(0), SEEK_END).toNumber();
    if (totalSize < 64) {
      throw new Error(`ark.choose: rawheap dump produced empty output (${totalSize} bytes)`);
    }

    // Parse DumpSectionIndex() at EOF: [secOffsets..., secCount(u32), secUnit(u32)].
    const tail = Memory.alloc(8);
    readExact(io, readFd, tail, 8, totalSize - 8);
    const secCount = tail.readU32();
    const secUnit = tail.add(4).readU32();
    if (secUnit !== 4 || secCount < 6 || secCount > 64) {
      throw new Error(`ark.choose: unexpected rawheap section index (${secCount}x${secUnit})`);
    }
    const secBytes = secCount * secUnit;
    if (secBytes + 8 > totalSize) {
      throw new Error('ark.choose: truncated rawheap section table');
    }
    const secBuf = Memory.alloc(secBytes);
    readExact(io, readFd, secBuf, secBytes, totalSize - 8 - secBytes);

    // Section 0 = RootTable, Section 1 = StringTable, Section 2 = ObjectTable + Memory.
    const objSecOff = secBuf.add(4 * 4).readU32();
    if (objSecOff + 8 > totalSize) {
      throw new Error(`ark.choose: invalid object table offset ${objSecOff}`);
    }

    const hdr = Memory.alloc(8);
    readExact(io, readFd, hdr, 8, objSecOff);
    const objCount = hdr.readU32();
    const itemSize = hdr.add(4).readU32();
    if (itemSize < Process.pointerSize || itemSize > 128) {
      throw new Error(`ark.choose: unsupported rawheap AddrTableItem size ${itemSize}`);
    }
    const tblBytes = objCount * itemSize;
    if (objSecOff + 8 + tblBytes > totalSize) {
      throw new Error('ark.choose: truncated rawheap object table');
    }

    const tblBuf = Memory.alloc(Math.max(tblBytes, 8));
    if (tblBytes > 0) readExact(io, readFd, tblBuf, tblBytes, objSecOff + 8);
    return { tblBuf, objCount, itemSize };
  } finally {
    if (readFd >= 0) io.close(readFd);
    io.unlink(temp.pathPtr);
  }
}

function parseCallbacks(callbacks) {
  if (callbacks === null || callbacks === undefined ||
      typeof callbacks !== 'object' || typeof callbacks.onMatch !== 'function') {
    throw new TypeError('ark.choose expects a callbacks object with onMatch');
  }
  return {
    onMatch: callbacks.onMatch,
    onComplete: typeof callbacks.onComplete === 'function' ? callbacks.onComplete : null,
    includeSubclasses: callbacks.includeSubclasses !== false,
    limit: typeof callbacks.limit === 'number' && callbacks.limit > 0 ? callbacks.limit : 0,
    gc: callbacks.gc === true
  };
}

function makeScanContext() {
  return {
    tmpSlot: Memory.alloc(Process.pointerSize),
    kindSlot: Memory.alloc(4),
    flagSlot: Memory.alloc(1),
    protoSlot: Memory.alloc(Process.pointerSize),
    valSlot: Memory.alloc(Process.pointerSize),
    errSlot: Memory.alloc(Process.pointerSize),
    lenSlot: Memory.alloc(8),
    scopeSlot: Memory.alloc(Process.pointerSize),
    strBuf: Memory.alloc(NAME_BUF_SIZE),
    ctorCStr: Memory.allocUtf8String('constructor'),
    protoCStr: Memory.allocUtf8String('prototype'),
    nameCStr: Memory.allocUtf8String('name'),
    objectProto: null,
    arrayProto: null
  };
}

function lookupGlobalPrototype(env, globalVal, ctorName, ctx) {
  ctx.valSlot.writePointer(ptr(0));
  if (bindings.getProperty(env, globalVal, Memory.allocUtf8String(ctorName), ctx.valSlot) !== 0) {
    return null;
  }
  const ctor = ctx.valSlot.readPointer();
  if (bindings.typeOf(env, ctor, ctx.kindSlot) !== 0 || ctx.kindSlot.readS32() !== 7) {
    return null;
  }
  ctx.valSlot.writePointer(ptr(0));
  if (bindings.getProperty(env, ctor, ctx.protoCStr, ctx.valSlot) !== 0) {
    return null;
  }
  const proto = ctx.valSlot.readPointer();
  if (bindings.typeOf(env, proto, ctx.kindSlot) !== 0 || ctx.kindSlot.readS32() !== 6) {
    return null;
  }
  return proto;
}

// Exclude class `.prototype` objects themselves (e.g., `Sub.prototype` when
// choosing `Base` with includeSubclasses: true): a class prototype satisfies
// `obj.constructor.prototype === obj`. Note: OpenHarmony's napi_has_own_property
// reports inherited properties, so we check `ctor.prototype === obj` directly.
function isPrototypeObject(env, val, ctx) {
  ctx.valSlot.writePointer(ptr(0));
  const st = bindings.getProperty(env, val, ctx.ctorCStr, ctx.valSlot);
  if (st !== 0) {
    if (st === 10) bindings.getAndClearException(env, ctx.errSlot);
    return false;
  }
  const ctor = ctx.valSlot.readPointer();
  if (bindings.typeOf(env, ctor, ctx.kindSlot) !== 0 || ctx.kindSlot.readS32() !== 7) {
    return false;
  }
  ctx.valSlot.writePointer(ptr(0));
  const st2 = bindings.getProperty(env, ctor, ctx.protoCStr, ctx.valSlot);
  if (st2 !== 0) {
    if (st2 === 10) bindings.getAndClearException(env, ctx.errSlot);
    return false;
  }
  ctx.flagSlot.writeU8(0);
  return bindings.strictEquals(env, ctx.valSlot.readPointer(), val, ctx.flagSlot) === 0 &&
    ctx.flagSlot.readU8() !== 0;
}

function functionNameEquals(env, ctor, targetName, targetByteLen, ctx) {
  ctx.valSlot.writePointer(ptr(0));
  const st = bindings.getProperty(env, ctor, ctx.nameCStr, ctx.valSlot);
  if (st !== 0) {
    if (st === 10) bindings.getAndClearException(env, ctx.errSlot);
    return false;
  }
  const nameVal = ctx.valSlot.readPointer();
  if (bindings.typeOf(env, nameVal, ctx.kindSlot) !== 0 || ctx.kindSlot.readS32() !== 4) {
    return false;
  }
  if (targetByteLen < NAME_BUF_SIZE - 1) {
    ctx.lenSlot.writeU64(0);
    if (bindings.readString(env, nameVal, ctx.strBuf, NAME_BUF_SIZE, ctx.lenSlot) !== 0) {
      return false;
    }
    const len = ctx.lenSlot.readU64().toNumber();
    if (len !== targetByteLen) return false;
    return ctx.strBuf.readUtf8String(len) === targetName;
  }
  ctx.lenSlot.writeU64(0);
  if (bindings.readString(env, nameVal, ptr(0), 0, ctx.lenSlot) !== 0) return false;
  const fullLen = ctx.lenSlot.readU64().toNumber();
  if (fullLen !== targetByteLen) return false;
  const buf = Memory.alloc(fullLen + 1);
  if (bindings.readString(env, nameVal, buf, fullLen + 1, ctx.lenSlot) !== 0) return false;
  return buf.readUtf8String(fullLen) === targetName;
}

function scanLiveHeap(env, vm, opts, ctx, matcher, handleScope) {
  const { tblBuf, objCount, itemSize } = dumpLiveObjectTable(vm, opts.gc);
  const scope = state.activeScope || handleScope;
  let count = 0;
  let stopped = false;

  for (let start = 0; start < objCount && !stopped; start += BATCH_SIZE) {
    const end = Math.min(start + BATCH_SIZE, objCount);
    ctx.scopeSlot.writePointer(ptr(0));
    const opened = bindings.openScope(env, ctx.scopeSlot) === 0;
    const innerScope = opened ? ctx.scopeSlot.readPointer() : null;
    try {
      for (let i = start; i < end; i++) {
        const addr = tblBuf.add(i * itemSize).readPointer();
        if (addr.isNull()) continue;

        ctx.tmpSlot.writePointer(addr);
        const napiVal = bindings.arkValueToNapiValue(env, ctx.tmpSlot);
        if (napiVal.isNull()) continue;

        if (bindings.typeOf(env, napiVal, ctx.kindSlot) !== 0 ||
            ctx.kindSlot.readS32() !== 6) {
          continue;
        }

        if (!matcher(napiVal, ctx)) continue;
        if (isPrototypeObject(env, napiVal, ctx)) continue;

        const wrapped = wrapReference(trackInScope(new ArkReference(env, napiVal), scope));
        count++;
        if (opts.onMatch(wrapped) === 'stop' || (opts.limit > 0 && count >= opts.limit)) {
          stopped = true;
          break;
        }
      }
    } finally {
      if (opened && innerScope !== null && !innerScope.isNull()) {
        bindings.closeScope(env, innerScope);
      }
    }
  }

  if (opts.onComplete !== null) opts.onComplete();
}

function chooseByConstructor(env, vm, ctorVal, callbacks, handleScope = null) {
  const opts = parseCallbacks(callbacks);
  if (bindings.instanceOf === null) {
    throw new Error('ark.choose requires napi_instanceof on this runtime');
  }
  const kindSlot = Memory.alloc(4);
  check(bindings.typeOf(env, ctorVal, kindSlot), 'choose target type');
  if (kindSlot.readS32() !== 7) {
    throw new TypeError('ark.choose export must be a constructor function');
  }

  let exactProto = null;
  if (!opts.includeSubclasses) {
    if (bindings.getPrototype === null) {
      throw new Error('ark.choose with includeSubclasses: false requires napi_get_prototype');
    }
    exactProto = out(slot => bindings.getProperty(env, ctorVal,
      Memory.allocUtf8String('prototype'), slot), 'constructor prototype');
  }

  const ctx = makeScanContext();
  scanLiveHeap(env, vm, opts, ctx, (napiVal, c) => {
    if (opts.includeSubclasses) {
      c.flagSlot.writeU8(0);
      const st = bindings.instanceOf(env, napiVal, ctorVal, c.flagSlot);
      if (st !== 0) {
        if (st === 10) bindings.getAndClearException(env, c.errSlot);
        return false;
      }
      return c.flagSlot.readU8() !== 0;
    }
    c.protoSlot.writePointer(ptr(0));
    const st = bindings.getPrototype(env, napiVal, c.protoSlot);
    if (st !== 0) {
      if (st === 10) bindings.getAndClearException(env, c.errSlot);
      return false;
    }
    c.flagSlot.writeU8(0);
    return bindings.strictEquals(env, c.protoSlot.readPointer(), exactProto, c.flagSlot) === 0 &&
      c.flagSlot.readU8() !== 0;
  }, handleScope);
}

function chooseByClassName(env, vm, className, callbacks, handleScope = null) {
  const opts = parseCallbacks(callbacks);
  if (bindings.getPrototype === null) {
    throw new Error('ark.choose requires napi_get_prototype on this runtime');
  }

  const ctx = makeScanContext();
  const globalVal = out(slot => bindings.getGlobal(env, slot), 'get global object');
  ctx.objectProto = lookupGlobalPrototype(env, globalVal, 'Object', ctx);
  ctx.arrayProto = lookupGlobalPrototype(env, globalVal, 'Array', ctx);

  const targetByteLen = utf8Length(className);
  const maxDepth = opts.includeSubclasses ? MAX_PROTO_DEPTH : 1;

  scanLiveHeap(env, vm, opts, ctx, (napiVal, c) => {
    let cur = napiVal;
    for (let depth = 0; depth < maxDepth; depth++) {
      c.protoSlot.writePointer(ptr(0));
      const st = bindings.getPrototype(env, cur, c.protoSlot);
      if (st !== 0) {
        if (st === 10) bindings.getAndClearException(env, c.errSlot);
        return false;
      }
      const proto = c.protoSlot.readPointer();
      if (proto.isNull()) return false;
      if (bindings.typeOf(env, proto, c.kindSlot) !== 0 || c.kindSlot.readS32() !== 6) {
        return false;
      }

      if (c.objectProto !== null) {
        c.flagSlot.writeU8(0);
        if (bindings.strictEquals(env, proto, c.objectProto, c.flagSlot) === 0 &&
            c.flagSlot.readU8() !== 0) {
          return className === 'Object';
        }
      }
      if (c.arrayProto !== null) {
        c.flagSlot.writeU8(0);
        if (bindings.strictEquals(env, proto, c.arrayProto, c.flagSlot) === 0 &&
            c.flagSlot.readU8() !== 0) {
          if (className === 'Array') return true;
          if (!opts.includeSubclasses) return false;
          return className === 'Object';
        }
      }

      c.valSlot.writePointer(ptr(0));
      const cst = bindings.getProperty(env, proto, c.ctorCStr, c.valSlot);
      if (cst === 10) {
        bindings.getAndClearException(env, c.errSlot);
      } else if (cst === 0) {
        const ctor = c.valSlot.readPointer();
        if (bindings.typeOf(env, ctor, c.kindSlot) === 0 && c.kindSlot.readS32() === 7 &&
            functionNameEquals(env, ctor, className, targetByteLen, c)) {
          // Verify `proto` is genuinely `ctor.prototype` (not an intermediate
          // Object.create prototype inheriting `constructor` from its parent).
          c.valSlot.writePointer(ptr(0));
          const pst = bindings.getProperty(env, ctor, c.protoCStr, c.valSlot);
          if (pst === 10) {
            bindings.getAndClearException(env, c.errSlot);
          } else if (pst === 0) {
            c.flagSlot.writeU8(0);
            if (bindings.strictEquals(env, c.valSlot.readPointer(), proto, c.flagSlot) === 0 &&
                c.flagSlot.readU8() !== 0) {
              return true;
            }
          }
        }
      }

      cur = proto;
    }
    return false;
  }, handleScope);
}

module.exports = { chooseByClassName, chooseByConstructor };
