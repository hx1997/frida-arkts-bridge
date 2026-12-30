'use strict';

// Native surface of the bridge. Everything here is a thin binding around
// NAPI / runtime exports; no runtime layout assumptions live here.

// Frida's module list can miss libraries that the process loaded, and the
// loader reports some of them under an unexpected name, so fall back to the
// system library directories before giving up.
function findModule(name) {
  try {
    return Process.getModuleByName(name);
  } catch (error) {
    const listed = Process.enumerateModules()
      .find(candidate => candidate.name === name || candidate.path.indexOf('/' + name) !== -1);
    if (listed !== undefined) return listed;
    for (const directory of ['/system/lib64/platformsdk/', '/system/lib64/']) {
      try {
        return Module.load(directory + name);
      } catch (ignored) {
        // Try the next location.
      }
    }
    throw error;
  }
}

const napi = findModule('libace_napi.z.so');
const ark = findModule('libark_jsruntime.so');

function api(module, name, result, args) {
  return new NativeFunction(module.getExportByName(name), result, args);
}

function tryApi(module, name, result, args) {
  const address = module.findExportByName(name);
  return address === null ? null : new NativeFunction(address, result, args);
}

const n = (name, result, args) => api(napi, name, result, args);
const tryN = (name, result, args) => tryApi(napi, name, result, args);

const bindings = {
  napi,
  ark,
  openScope: n('napi_open_handle_scope', 'int', ['pointer', 'pointer']),
  closeScope: n('napi_close_handle_scope', 'int', ['pointer', 'pointer']),
  getGlobal: n('napi_get_global', 'int', ['pointer', 'pointer']),
  strictEquals: n('napi_strict_equals', 'int',
    ['pointer', 'pointer', 'pointer', 'pointer']),
  instanceOf: tryN('napi_instanceof', 'int',
    ['pointer', 'pointer', 'pointer', 'pointer']),
  getPrototype: tryN('napi_get_prototype', 'int',
    ['pointer', 'pointer', 'pointer']),
  loadModule: n('napi_load_module_with_info', 'int',
    ['pointer', 'pointer', 'pointer', 'pointer']),
  getProperty: n('napi_get_named_property', 'int',
    ['pointer', 'pointer', 'pointer', 'pointer']),
  setProperty: n('napi_set_named_property', 'int',
    ['pointer', 'pointer', 'pointer', 'pointer']),
  hasOwnProperty: n('napi_has_own_property', 'int',
    ['pointer', 'pointer', 'pointer', 'pointer']),
  deleteProperty: n('napi_delete_property', 'int',
    ['pointer', 'pointer', 'pointer', 'pointer']),
  defineProperties: tryN('napi_define_properties', 'int',
    ['pointer', 'pointer', 'ulong', 'pointer']),
  getPropertyNames: n('napi_get_property_names', 'int',
    ['pointer', 'pointer', 'pointer']),
  getAllPropertyNames: n('napi_get_all_property_names', 'int',
    ['pointer', 'pointer', 'int', 'int', 'int', 'pointer']),
  getElement: n('napi_get_element', 'int',
    ['pointer', 'pointer', 'uint', 'pointer']),
  setElement: n('napi_set_element', 'int',
    ['pointer', 'pointer', 'uint', 'pointer']),
  getArrayLength: n('napi_get_array_length', 'int',
    ['pointer', 'pointer', 'pointer']),
  isArray: n('napi_is_array', 'int', ['pointer', 'pointer', 'pointer']),
  createArray: n('napi_create_array_with_length', 'int',
    ['pointer', 'ulong', 'pointer']),
  createObject: n('napi_create_object', 'int', ['pointer', 'pointer']),
  newInstance: n('napi_new_instance', 'int',
    ['pointer', 'pointer', 'ulong', 'pointer', 'pointer']),
  callFunction: n('napi_call_function', 'int',
    ['pointer', 'pointer', 'pointer', 'ulong', 'pointer', 'pointer']),
  typeOf: n('napi_typeof', 'int', ['pointer', 'pointer', 'pointer']),
  createString: n('napi_create_string_utf8', 'int',
    ['pointer', 'pointer', 'ulong', 'pointer']),
  readString: n('napi_get_value_string_utf8', 'int',
    ['pointer', 'pointer', 'pointer', 'ulong', 'pointer']),
  coerceToString: tryN('napi_coerce_to_string', 'int',
    ['pointer', 'pointer', 'pointer']),
  createDouble: n('napi_create_double', 'int', ['pointer', 'double', 'pointer']),
  readDouble: n('napi_get_value_double', 'int', ['pointer', 'pointer', 'pointer']),
  getBoolean: n('napi_get_boolean', 'int', ['pointer', 'bool', 'pointer']),
  readBoolean: n('napi_get_value_bool', 'int', ['pointer', 'pointer', 'pointer']),
  getUndefined: n('napi_get_undefined', 'int', ['pointer', 'pointer']),
  getNull: n('napi_get_null', 'int', ['pointer', 'pointer']),
  createBigIntInt64: tryN('napi_create_bigint_int64', 'int',
    ['pointer', 'int64', 'pointer']),
  createBigIntUint64: tryN('napi_create_bigint_uint64', 'int',
    ['pointer', 'uint64', 'pointer']),
  getValueBigIntInt64: tryN('napi_get_value_bigint_int64', 'int',
    ['pointer', 'pointer', 'pointer', 'pointer']),
  isDate: tryN('napi_is_date', 'int', ['pointer', 'pointer', 'pointer']),
  createDate: tryN('napi_create_date', 'int', ['pointer', 'double', 'pointer']),
  getDateValue: tryN('napi_get_date_value', 'int', ['pointer', 'pointer', 'pointer']),
  isArrayBuffer: tryN('napi_is_arraybuffer', 'int', ['pointer', 'pointer', 'pointer']),
  getArrayBufferInfo: tryN('napi_get_arraybuffer_info', 'int',
    ['pointer', 'pointer', 'pointer', 'pointer']),
  createArrayBuffer: tryN('napi_create_arraybuffer', 'int',
    ['pointer', 'ulong', 'pointer', 'pointer']),
  isTypedArray: tryN('napi_is_typedarray', 'int', ['pointer', 'pointer', 'pointer']),
  getTypedArrayInfo: tryN('napi_get_typedarray_info', 'int',
    ['pointer', 'pointer', 'pointer', 'pointer', 'pointer', 'pointer', 'pointer']),
  createTypedArray: tryN('napi_create_typedarray', 'int',
    ['pointer', 'int', 'ulong', 'pointer', 'ulong', 'pointer']),
  isDataView: tryN('napi_is_dataview', 'int', ['pointer', 'pointer', 'pointer']),
  getDataViewInfo: tryN('napi_get_dataview_info', 'int',
    ['pointer', 'pointer', 'pointer', 'pointer', 'pointer', 'pointer']),
  createDataView: tryN('napi_create_dataview', 'int',
    ['pointer', 'ulong', 'pointer', 'ulong', 'pointer']),
  createReference: n('napi_create_reference', 'int',
    ['pointer', 'pointer', 'uint', 'pointer']),
  getReferenceValue: n('napi_get_reference_value', 'int',
    ['pointer', 'pointer', 'pointer']),
  deleteReference: n('napi_delete_reference', 'int', ['pointer', 'pointer']),
  createFunction: n('napi_create_function', 'int',
    ['pointer', 'pointer', 'ulong', 'pointer', 'pointer', 'pointer']),
  defineClass: n('napi_define_class', 'int',
    ['pointer', 'pointer', 'ulong', 'pointer', 'pointer', 'ulong', 'pointer', 'pointer']),
  isConstructor: api(ark, '_ZN5panda10JSValueRef13IsConstructorEPKNS_10ecmascript6EcmaVME',
    'bool', ['pointer', 'pointer']),
  isPromise: n('napi_is_promise', 'int', ['pointer', 'pointer', 'pointer']),
  createPromise: n('napi_create_promise', 'int', ['pointer', 'pointer', 'pointer']),
  resolveDeferred: n('napi_resolve_deferred', 'int', ['pointer', 'pointer', 'pointer']),
  rejectDeferred: n('napi_reject_deferred', 'int', ['pointer', 'pointer', 'pointer']),
  isError: n('napi_is_error', 'int', ['pointer', 'pointer', 'pointer']),
  getCallbackInfo: n('napi_get_cb_info', 'int',
    ['pointer', 'pointer', 'pointer', 'pointer', 'pointer', 'pointer']),
  throwError: n('napi_throw_error', 'int', ['pointer', 'pointer', 'pointer']),
  getAndClearException: n('napi_get_and_clear_last_exception', 'int',
    ['pointer', 'pointer']),
  getEnv: api(ark, '_ZN5panda6JSNApi6GetEnvEPNS_10ecmascript6EcmaVME',
    'pointer', ['pointer']),
  createThreadsafeFunction: n('napi_create_threadsafe_function', 'int',
    ['pointer', 'pointer', 'pointer', 'pointer', 'ulong', 'ulong', 'pointer',
      'pointer', 'pointer', 'pointer', 'pointer']),
  callThreadsafeFunction: n('napi_call_threadsafe_function', 'int',
    ['pointer', 'pointer', 'int']),
  releaseThreadsafeFunction: n('napi_release_threadsafe_function', 'int',
    ['pointer', 'int']),
  removeEnvCleanupHook: n('napi_remove_env_cleanup_hook', 'int',
    ['pointer', 'pointer', 'pointer']),
  addEnvCleanupHook: n('napi_add_env_cleanup_hook', 'int',
    ['pointer', 'pointer', 'pointer']),
  setRawHeapCropLevel: tryApi(ark,
    '_ZN5panda9DFXJSNApi21SetJsRawHeapCropLevelENS_10ecmascript20RawHeapDumpCropLevelE',
    'void', ['int']),
  dumpHeapSnapshotToPath: tryApi(ark,
    '_ZN5panda9DFXJSNApi16DumpHeapSnapshotEPKNS_10ecmascript6EcmaVMERKNSt3__h12basic_stringIcNS5_11char_traitsIcEENS5_9allocatorIcEEEERKNS1_18DumpSnapShotOptionERKNS5_8functionIFvhEEE',
    'void', ['pointer', 'pointer', 'pointer', 'pointer']),
  hasHandleNodeIdMap: ark.findExportByName(
    '_ZN5panda9DFXJSNApi18GetHandleNodeIdMapEPKNS_10ecmascript6EcmaVME') !== null,
  arkValueToNapiValue: tryApi(napi,
    '_ZN15ArkNativeEngine19ArkValueToNapiValueEP10napi_env__N5panda5LocalINS2_10JSValueRefEEE',
    'pointer', ['pointer', 'pointer'])
};

function exceptionMessage(env) {
  if (env === null) return null;
  const slot = Memory.alloc(Process.pointerSize);
  if (bindings.getAndClearException(env, slot) !== 0) return null;
  let value = slot.readPointer();
  if (value.isNull()) return null;

  // Keep thrown objects in the current handle scope. Reading their message
  // must not create a persistent reference or report a second exception.
  const kind = Memory.alloc(4);
  if (bindings.typeOf(env, value, kind) !== 0) return null;
  if (kind.readS32() === 6 || kind.readS32() === 7) {
    const status = bindings.getProperty(env, value,
      Memory.allocUtf8String('message'), slot);
    if (status !== 0) {
      if (status === 10) bindings.getAndClearException(env, slot);
      return null;
    }
    value = slot.readPointer();
    if (bindings.typeOf(env, value, kind) !== 0) return null;
  }
  if (kind.readS32() !== 4) return null;

  if (bindings.readString(env, value, ptr(0), 0, slot) !== 0) return null;
  const size = slot.readU64().toNumber();
  const bytes = Memory.alloc(size + 1);
  if (bindings.readString(env, value, bytes, size + 1, slot) !== 0) return null;
  return bytes.readUtf8String();
}

function utf8Length(text) {
  let length = 0;
  for (const character of text) {
    const code = character.codePointAt(0);
    length += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return length;
}

module.exports = { findModule, bindings, exceptionMessage, utf8Length };
