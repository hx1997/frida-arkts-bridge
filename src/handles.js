'use strict';

const state = require('./state');

// Tracks ArkReference and revocable callback handles created within a single
// Ark.perform / Ark.performNow callback. Unretained temporary handles are
// released automatically when the callback finishes (or settles for async
// callbacks); handles returned from the callback or passed to retain() escape
// the scope and stay alive until released manually or collected by GC.
class HandleScope {
  constructor() {
    this.items = new Set();
    this.disposed = false;
  }

  track(item) {
    if (this.disposed || item === null || item === undefined) return item;
    if (item._released) return item;
    if (item._scope !== undefined && item._scope !== null && item._scope !== this) {
      item._scope.untrack(item);
    }
    this.items.add(item);
    item._scope = this;
    return item;
  }

  untrack(item) {
    if (item === null || item === undefined) return;
    this.items.delete(item);
    if (item._scope === this) item._scope = null;
  }

  // Exempt handles that escape via a callback return value (including shallow
  // arrays and plain objects) so `const x = await Ark.perform(ark => ...)`
  // stays usable without forcing a redundant retain() call.
  escape(value, depth = 0, seen = null) {
    if (value === null || value === undefined || typeof value !== 'object') return;
    if (depth > 4) return;
    const raw = typeof value.$unwrap === 'function' ? value.$unwrap() : value;
    if (this.items.has(raw)) {
      this.untrack(raw);
      return;
    }
    if (seen === null) seen = new Set();
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) this.escape(value[i], depth + 1, seen);
      return;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      for (const key of Object.keys(value)) {
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (desc !== undefined && 'value' in desc) {
          this.escape(desc.value, depth + 1, seen);
        }
      }
    }
  }

  // Synchronous cleanup while already running on the ArkTS thread.
  disposeSync(env) {
    if (this.disposed) return;
    this.disposed = true;
    const items = Array.from(this.items);
    this.items.clear();
    for (const item of items) {
      if (item._scope === this) item._scope = null;
      if (item._released) continue;
      try {
        if (typeof item._releaseSync === 'function') {
          item._releaseSync(env);
        }
      } catch (error) {
        if (!state.disposed) console.error('HandleScope cleanup error:', error);
      }
    }
  }

  // Deferred cleanup after an async perform callback settles.
  disposeAsync() {
    if (this.disposed) return Promise.resolve();
    if (this.items.size === 0) {
      this.disposed = true;
      return Promise.resolve();
    }
    if (state.disposed) {
      this.disposed = true;
      const items = Array.from(this.items);
      this.items.clear();
      for (const item of items) {
        if (item._scope === this) item._scope = null;
        if (typeof item._detachLocal === 'function') item._detachLocal();
      }
      return Promise.resolve();
    }
    return state.perform(() => {
      this.disposeSync(state.env);
    }).catch(error => {
      if (!state.disposed) console.error('HandleScope async cleanup error:', error);
    });
  }
}

module.exports = { HandleScope };
