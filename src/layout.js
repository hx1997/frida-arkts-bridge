'use strict';

const { snapshot } = require('./memory');

// JSFunction layout knowledge.
//
// A JSFunction keeps its Method pointer and a cached code entry side by side,
// and both mirror the same entry for bytecode functions. NAPI functions use
// a native Method and keep their callback entry on the function itself.
// Cached references dispatch through exactly
// these slots, so rewriting them redirects calls that never look the property
// up again. Dispatch fields share a base layout with NAPI functions. The
// original HClass and allocation shape remain intact; a runtime-allocated
// clone retains the complete original function for callOriginal and restore.
//
// The absolute offset of the Method pointer differs between runtime versions
// (24 on 6.0, 32 on 7.0), but the fields that follow it are fixed relative to
// it: CodeEntry, Length/flags, ProtoOrHClass, LexicalEnv, HomeObject. So the
// layout is discovered from the mirror invariant instead of hardcoded offsets,
// and the copy size follows from the discovered offset.

const MIRROR_FIELD = 32; // Method::codeEntryOrLiteral
const METHOD_TAIL = 48; // Method .. HomeObject span inside the function object
const SCAN_START = 8;
const SCAN_END = 96;

const layouts = new Map();

function probe(fields, methodOffset) {
  try {
    const method = fields.add(methodOffset).readPointer();
    if (method.isNull() || !method.and(7).equals(ptr(0))) return null;
    const methodFields = snapshot(method, MIRROR_FIELD + Process.pointerSize);
    const entry = fields.add(methodOffset + Process.pointerSize).readPointer();
    if (entry.isNull()) return null;
    const mirror = methodFields.add(MIRROR_FIELD).readPointer();
    if (!mirror.equals(entry)) {
      // Native Method callField::IsNative is bit 60. The function bitfield
      // follows its 32-bit length and marks NAPI calls with bit 5.
      const native = methodFields.add(16).readU64().shr(60).and(1).toNumber() !== 0;
      const callNapi = (fields.add(methodOffset + 20).readU32() & 32) !== 0;
      if (!native || !callNapi) return null;
      const range = Process.findRangeByAddress(entry);
      if (range === null || range.protection.indexOf('x') === -1) return null;
    }
    // A Method is a heap object, so its class word is a tagged pointer.
    const classWord = methodFields.readPointer();
    if (classWord.isNull()) return null;
    return { method, entry };
  } catch (error) {
    return null;
  }
}

function stillValid(layout) {
  try {
    const fields = snapshot(layout.object, layout.methodOffset + 24);
    return probe(fields, layout.methodOffset) !== null;
  } catch (error) {
    return false;
  }
}

function functionLayout(handle) {
  const object = handle.readPointer();

  const cached = layouts.get(object.toString());
  if (cached !== undefined) {
    if (stillValid(cached)) return cached;
    layouts.delete(object.toString());
  }

  const fields = snapshot(object, SCAN_END + Process.pointerSize * 2);
  const matches = [];
  for (let offset = SCAN_START; offset <= SCAN_END; offset += Process.pointerSize) {
    if (probe(fields, offset) !== null) matches.push(offset);
  }
  if (matches.length !== 1) {
    throw new Error(`Unable to locate the JSFunction method slots ` +
      `(${matches.length} mirror candidates)`);
  }
  const layout = {
    object,
    methodOffset: matches[0],
    copySize: matches[0] + METHOD_TAIL
  };
  snapshot(object, layout.copySize);
  layouts.set(object.toString(), layout);
  return layout;
}

function snapshotWords(source, size) {
  const fields = snapshot(source, size);
  const words = [];
  for (let offset = 0; offset < size; offset += Process.pointerSize) {
    words.push(fields.add(offset).readPointer());
  }
  return words;
}

function restoreWords(destination, words) {
  words.forEach((word, index) => {
    destination.add(index * Process.pointerSize).writePointer(word);
  });
}

function copyWords(destination, source, size) {
  restoreWords(destination, snapshotWords(source, size));
}

module.exports = {
  functionLayout,
  snapshotWords,
  restoreWords,
  copyWords,
  MIRROR_FIELD,
  METHOD_TAIL
};