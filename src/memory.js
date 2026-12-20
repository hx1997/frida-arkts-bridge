'use strict';

// Copy runtime structures without dereferencing speculative pointers.
// Reject partial kernel reads before inspecting the local copy.
function snapshot(address, size) {
  const bytes = address.readVolatile(size);
  if (bytes === null || bytes.byteLength !== size) {
    throw new Error('Incomplete structure read at ' + address);
  }
  const copy = Memory.alloc(size);
  copy.writeByteArray(bytes);
  return copy;
}

module.exports = { snapshot };
