'use strict';

const state = require('./state');
const { exceptionMessage } = require('./native');

const NAPI_OK = 0;
const NAPI_PENDING_EXCEPTION = 10;

function check(status, action) {
  if (status === NAPI_OK) return;
  const message = status === NAPI_PENDING_EXCEPTION ? exceptionMessage(state.env) : null;
  if (message !== null && typeof message === 'string' && message.length !== 0) {
    throw new Error(`${action}: ${message}`);
  }
  throw new Error(`${action}: status ${status}`);
}

// napi calls that hand back one value through an out pointer.
function out(call, action) {
  const slot = Memory.alloc(Process.pointerSize);
  check(call(slot), action);
  return slot.readPointer();
}

module.exports = { check, out, NAPI_OK, NAPI_PENDING_EXCEPTION };