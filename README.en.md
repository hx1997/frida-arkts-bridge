# frida-arkts-bridge

[简体中文](README.md) · **English**

[![GitHub Stars](https://img.shields.io/github/stars/hx1997/frida-arkts-bridge)](https://github.com/hx1997/frida-arkts-bridge/stargazers)
![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?logo=javascript&logoColor=black)
[![License: MIT](https://img.shields.io/badge/license-MIT-238636)](LICENSE)

> [frida-hmos](https://github.com/hx1997/frida-hmos) provides the Frida runtime on HarmonyOS through frida-server or Gadget. This library adds ArkTS support.

frida-arkts-bridge is a pure JavaScript bridge between [Frida](https://frida.re) and ArkTS on OpenHarmony and HarmonyOS. It runs in the app process without a separate client, RPC or preregistered callbacks. The following operations run on the ArkTS thread.

- Load modules by path and list their exports
- Read and write properties, construct objects and call instance or static methods
- Convert primitives, BigInt, binary buffers/views, Date/RegExp and promises in both directions
- Inspect object metadata and dump recursive snapshots safely via N-API without invoking getters
- Create revocable ArkTS callbacks and listener proxies, enumerate live heap instances (`choose`), with automatic handle scoping and `$`-prefixed object wrappers
- Hook ArkTS methods and constructors, call the original implementation and restore it
- Deoptimize individual AOT-compiled methods so the interpreter handles subsequent calls

## Source layout

```
src/
  index.js            Global Ark API
  scheduler.js        ArkTS thread scheduling and startup detection
  state.js            Shared scheduler and lifecycle state
  enumerate.js        Loaded modules and records
  native.js           N-API and runtime bindings
  errors.js           N-API status checks and exceptions
  handles.js          Automatic HandleScope tracking for Ark.perform
  values.js           Value conversion (primitives/BigInt/binary/Date/RegExp) and ArkReference
  callbacks.js        Revocable callbacks (ark.callback) and listener proxies (ark.createProxy)
  choose.js           Live heap instance enumeration via RawHeapDump (ark.choose)
  inspect.js          Safe N-API object inspection (inspect) and recursive snapshots (dump)
  wrap.js             `$`-prefixed Proxy wrapper for ArkTS references
  layout.js           JSFunction layout detection and snapshots
  clone.js            Function cloning and native Method lookup
  hook.js             Method and constructor hooks, original calls and async context
  promise.js          Promise conversion and lifetime management
  promise-observer.js Settlement notifications and revocable callbacks
  deopt.js            Interpreter bridge discovery and AOT deoptimization
  scope.js            Callback scope for Ark.perform
  backtrace.js        Error stacks, synchronous unwinding and async frames
docs/
  arkts-model.md      Modules, exports, namespaces and records (in Chinese)
build.js              Dependency-free bundler
```

## Build

```bash
node build.js          # Generates dist/arkts.js
```

The build script inlines the CommonJS modules in `src/` into a single IIFE without npm dependencies. You can also compile `src/index.js` directly with frida-compile.

## Using the bridge with Frida

### Option 1. Frida CLI

Load the bundle as a script through Gadget or frida-server. To attach to a running app, use the following commands.

```bash
hdc shell "/data/local/tmp/frida-server -l 127.0.0.1:27052"
hdc fport tcp:37052 tcp:27052
frida -H 127.0.0.1:37052 -p $(hdc shell pidof com.example.app) -l dist/arkts.js
```

Spawn requires a root shell (`hdc shell whoami` returns `root`). On OpenHarmony 7.0, disable preloading and restart appspawn first.

```bash
hdc shell param set persist.appspawn.preload false
hdc shell 'kill -9 $(pidof appspawn)'
```

Then start the app in spawn mode.

```bash
frida -H 127.0.0.1:37052 -f com.example.app -l dist/arkts.js
```

During startup, `Ark.perform` queues callbacks until the ArkTS event loop is ready. The bridge has been tested with frida-server attach and spawn on 6.0 and 7.0 x86_64 emulators and with Gadget attach on an arm64 phone.

### Option 2. Gadget script

Configure a startup script in `frida-gadget.config` or load `dist/arkts.js` through a session with `script.load()`.

```bash
hdc fport tcp:37042 tcp:27042
frida -H 127.0.0.1:37042 -n Gadget -l dist/arkts.js
```

The bridge requires no callback registration in the ArkTS app.

### Option 3. Embed in your agent

```js
require('./dist/arkts.js');   // Define globalThis.Ark
Ark.perform((ark) => { /* ... */ });
```

## Quick start

```js
Ark.perform(async (ark) => {
  // 1. Look up path and moduleInfo at runtime
  console.log(ark.bundleName());      // 'com.example'
  console.log(ark.modules());         // ['entry']
  const records = ark.records('entry');
  console.log(records);               // ['entry/src/main/ets/pages/Model', ...]

  // 2. Load the record namespace and extract an export
  //    Object handles are wrapped in a `$`-namespaced Proxy by default.
  const Model = ark.load(
    records.find((name) => name.endsWith('/Model')));
  const Probe = ark.use(Model, 'Probe');

  // 3. Construct, call methods directly and inspect (explicit ark.construct/call still work)
  const probe = Probe.$new(5);
  console.log(probe.add(7));          // 12
  console.log(probe.$dump());         // Safe snapshot without triggering getters

  // 4. Hook the method entry, including calls through cached references
  const cached = probe.$get('add');
  const hook = probe.$hook('add', (call) => {
    const original = call.callOriginal(call.args[0]);
    return original + 1000;
  });
  console.log(ark.invoke(cached, probe, 7)); // 1012

  // 5. Restore the original method (unretained handles auto-release on perform exit)
  await hook.restore();
});
```

System APIs also have module identifiers. This example lists methods on `@ohos.systemDateTime`, hooks `getCurrentTime` and invokes it directly. The replacement calls the original and returns its promise.

```js
let systemDateTime;
let timeHook;

Ark.perform((ark) => {
  systemDateTime = ark.retain(ark.load('@ohos.systemDateTime'));
  console.log(systemDateTime.$methods()); // Includes getCurrentTime

  timeHook = systemDateTime.$hook('getCurrentTime', (call) => {
    console.log('getCurrentTime args:', call.args);
    return call.callOriginal(...call.args);
  });
  return systemDateTime.getCurrentTime(false); // Triggers hook, returns Frida Promise
}).then((time) => {
  console.log(time); // Time returned by the promise
  return timeHook.restore();
})
  .then(() => systemDateTime.$release())
  .catch(console.error);
```

To pass a Frida function or listener object into ArkTS, use `ark.callback` and `ark.createProxy`
(backed by `Proxy.revocable` so handles are revoked cleanly on release or unload):

```js
Ark.perform(async (ark) => {
  // 1. ark.callback: pass a sync or async Frida function into ArkTS
  const mapper = ark.callback((x, i) => x * 10 + i);
  console.log(ark.cast([1, 2, 3]).map(mapper)); // [10, 21, 32]

  const onResult = ark.callback(async (n) => n * 2);
  const PromiseCtor = ark.global().$get('Promise');
  const value = await ark.cast(PromiseCtor.resolve(21)).$invoke('then', onResult);
  console.log(value); // 42

  // 2. ark.createProxy: build a duck-typing listener/interface object
  const listener = ark.createProxy({
    tag: 'frida-listener',
    onEvent(code, msg) {
      console.log('event:', code, msg);
      return true;
    }
  });
  // Call ark.retain(listener) if it must outlive Ark.perform, then await listener.release()
  console.log(ark.call(listener, 'onEvent', 200, 'ready')); // true

  // 3. ark.choose: enumerate live heap instances (Java.choose style)
  // Form 1: match by class name (also finds built-ins, unexported classes and @Component structs)
  ark.choose('Index', {
    onMatch(instance) {
      console.log(instance.$className, instance.$dump());
      // Return 'stop' to stop enumerating early
    },
    onComplete() {
      console.log('choose done');
    }
  });

  // Form 2: match a specific module export via instanceof (avoids class name collisions)
  ark.choose('entry/src/main/ets/pages/Model', 'Probe', {
    includeSubclasses: true,
    onMatch(instance) {
      console.log(instance.add(1));
    }
  });
});
```

`Ark.perform` returns a promise. The callback runs in a handle scope on the ArkTS thread and can call N-API directly. Returned object references are wrapped in a `$`-namespaced Proxy by default (`obj instanceof Ark.Reference` remains `true`): non-`$` properties forward as ArkTS method calls, `$`-prefixed properties perform bridge operations (`$get`, `$set`, `$dump`, `$new`, `$hook`, `$release`), and `ark.unwrap(obj)` (or `obj.$unwrap()`) returns the raw `ArkReference`. If you are already on the ArkTS thread, use `Ark.performNow` for synchronous work.

## Choosing path and moduleInfo

See the [ArkTS runtime model](docs/arkts-model.md) for an introduction to modules, exports, namespaces and records in Chinese.

`ark.load(path, [moduleInfo])` calls `napi_load_module_with_info(env, path, module_info)`. You can inspect the loaded HAP/HSP modules and record paths from the runtime.

```js
Ark.perform((ark) => {
  ark.bundleName();       // Current bundle, e.g. 'com.h7.sideapp'
  ark.moduleName();       // Current module, e.g. 'entry'
  ark.modules();          // Loaded HAP/HSP modules, e.g. ['entry']
  ark.records('entry');   // Record names usable as path values
});
```

- `path` is a module specifier: a record path from `ark.records(moduleName)` (e.g. `entry/src/main/ets/pages/Model`), a system API (`@ohos.deviceInfo`), a HAR/HSP/ohpm package name (`hsp`, `@ohos/axios`), or an app native library (`libentry.so`).
- `moduleInfo` (optional) identifies the hosting HAP/HSP context as `<bundleName>/<moduleName>` or just `<moduleName>` for the current bundle. When omitted, system APIs pass `NULL` and app specifiers infer the matching loaded HAP/HSP or fall back to the current module. For HAR/HSP/ohpm packages and app `.so` libraries, pass the hosting HAP/HSP (typically `'entry'`) if needed.

### Deriving names from the project

Find `bundleName` in `AppScope/app.json5` and the hosting HAP/HSP `name` in `module.json5` (often `entry`). Record paths usually match the source path relative to the project root, without the extension.

| Target | `path` example | `moduleInfo` |
| --- | --- | --- |
| HAP source file (`entry/src/main/ets/pages/Model.ets`) | `entry/src/main/ets/pages/Model` | Optional, or `'entry'` / `'bundleName/entry'` |
| HAR / HSP source or package | `library/src/main/ets/utils/Format` / `har_name` / `hsp_name` | Hosting HAP/HSP (e.g. `'entry'`) |
| ohpm package | `@ohos/axios` | Hosting HAP/HSP (e.g. `'entry'`) |
| App native library | `libentry.so` | Hosting HAP/HSP (e.g. `'entry'`) |
| System API | `@ohos.deviceInfo` | Optional (`NULL`) |

Ability records can follow the layout inside the HAP. Both `entry/ets/entryability/EntryAbility` and `entry/src/main/ets/entryability/EntryAbility` occur.

For installed apps, `hdc shell bm dump -n <bundleName>` shows bundle and module names. A load error includes the attempted path in `load module <path>: ...`.

### Limitations

- The bridge loads modules in the current app and system APIs available to it, such as `@ohos.util` and `@ohos.systemDateTime`. Cross-app loading is unsupported.
- Module enumeration covers loaded Panda files. Record enumeration requires a recognized runtime layout.

## API

The callback passed to `Ark.perform` receives the following methods on `ark`.

| API | Behavior |
| --- | --- |
| `ark.load(path, [moduleInfo])` | Loads a system API (`@ohos.*`), app record, HAR/HSP/ohpm package or native `.so` via `napi_load_module_with_info` and returns its namespace; infers `moduleInfo` when omitted. |
| `ark.global()` / `ark.getContext()` | Returns a reference to `globalThis` or invokes `globalThis.getContext()`. |
| `ark.apiVersion()` / `ark.osVersion()` | Reads `sdkApiVersion` and `osFullName` from `@ohos.deviceInfo`. |
| `ark.use(namespace, name)` | Gets a named export from a namespace. |
| `ark.use(path, name, [moduleInfo])` | Loads a module and gets a named export. Omit `name` to get the namespace. |
| `ark.bundleName()` | Returns the current bundle name. |
| `ark.moduleName()` | Returns the current module name. |
| `ark.modules()` | Lists loaded HAP/HSP modules and includes the current module. |
| `ark.records([moduleName])` | Lists record names for a module. Defaults to the current module; results can be passed directly to `ark.load`. |
| `ark.property(object, name)` | Reads a property. Returns primitive values directly and objects as wrapped references. |
| `ark.cast(value)` | Wraps a value as a proxied reference. Existing wrapped references pass through unchanged. |
| `ark.retain(value)` | Exempts a reference, callback or proxy from the current `Ark.perform` handle scope so it survives after the callback ends. |
| `ark.wrap(value)` / `ark.unwrap(value)` | Ensures a `$`-namespaced Proxy wrapper / unwraps to the underlying raw `ArkReference`. Bridge object references are wrapped by default (`$get`, `$set`, `$inspect`, `$dump`, `$new`, `$super`, `$readBytes`, `$writeBytes`, `$hook`, `$retain`, `$release`, `$unwrap`, `$ref`; other properties forward as ArkTS method calls). |
| `ark.inspect(object, [options])` | Walks the prototype chain via property descriptors without invoking getters. |
| `ark.dump(object, [options])` | Produces a bounded recursive snapshot handling cycles, BigInt, binary previews, Date and accessors. |
| `ark.readBytes(object, [offset, length])` / `ark.writeBytes(object, data, [offset])` | Reads or mutates bytes of an ArkTS `ArrayBuffer`, `TypedArray` or `DataView` in place. |
| `ark.callback(fn, [name])` | Wraps a Frida function in a `Proxy.revocable`-backed ArkTS callback (supports async functions returning Promises). |
| `ark.createProxy(spec)` | Creates an ArkTS duck-typing listener/interface object with revocable methods. |
| `ark.choose(className, callbacks)` / `ark.choose(path, name, callbacks)` | Enumerates live reachable heap instances via `DFXJSNApi::DumpHeapSnapshot` (binary rawheap) and `ArkValueToNapiValue`. Single string matches prototype-chain `constructor.name` (works for unexported classes and `@Component` structs); `(path, name)` resolves the exported constructor for exact `instanceof` matching. Takes `{ onMatch(instance), onComplete(), includeSubclasses, limit, gc, moduleInfo }`; returning `'stop'` from `onMatch` ends enumeration early. |
| `ark.backtrace([mode])` | Returns stack text and parsed frames. The `symbols` mode can include asynchronous frames. |
| `ark.names(object)` | Lists property names on an object or namespace. |
| `ark.methods(object)` | Lists instance methods along the prototype chain. |
| `ark.statics(type)` | Lists static methods. |
| `ark.construct(type, ...args)` | Constructs an instance with `new`. |
| `ark.call(receiver, name, ...args)` | Calls a method by name. An ArkTS promise becomes a Frida promise. |
| `ark.invoke(fn, receiver, ...args)` | Calls a function reference with `receiver` as `this`. |
| `ark.set(receiver, name, value)` / `ark.delete(receiver, name)` | Sets or deletes a property. |
| `ark.hasOwn(receiver, name)` | Checks whether a property belongs directly to the object. |
| `ark.hook(receiver, name, replacement)` | Supports methods and constructors. Returns a handle with an asynchronous `restore()` method. |
| `ark.deopt(fn)` | Requests method-level deoptimization. Returns `false` for a method without AOT code. |

The global `Ark` object exposes the following API.

| API | Behavior |
| --- | --- |
| `Ark.perform(fn)` | Runs `fn(ark)` on the ArkTS thread. Waits for the runtime to become ready at startup and returns a promise. |
| `Ark.performNow(fn)` | Runs synchronously on the ArkTS thread. Throws on other threads. |
| `Ark.isMainThread()` | Checks whether the current thread is the main ArkTS thread. |
| `Ark.available` | Indicates whether the VM and environment are ready. |
| `Ark.retain(ref)` | Keeps a reference across callbacks. |
| `Ark.backtrace([mode])` | Returns stack data with `mode`, `source`, `text` and `frames`. The default `raw` mode requires the ArkTS thread. The `symbols` mode captures the current thread. |
| `Ark.modules()` | Returns loaded module names synchronously. |
| `Ark.records(moduleName)` | Returns record names synchronously for the specified module. |
| `Ark.dispose()` | Rejects pending work, releases references and waits for scheduler cleanup. Restore all hooks first. |
| `Ark.describe()` | Reports the VM, environment, main thread ID, hook count and scheduling state. |
| `Ark.Reference` / `Ark.Callback` / `Ark.Proxy` | Handle types for references, revocable callbacks and listener proxies. Unretained handles created inside `Ark.perform` are released automatically when the callback settles unless returned or retained. |

### Hook callbacks

The replacement receives a call context.

```js
{
  env,                  // Current N-API environment
  receiver,             // Native this, valid during this callback
  newTarget,            // Native new.target for constructors, null otherwise
  args,                 // Converted arguments
  callOriginal(...args) // Invoke the original through its clone
}
```

The bridge converts return values and Frida promises back to ArkTS. Exceptions and promise rejections propagate to the caller. After an asynchronous operation, `callOriginal` schedules the original call on the ArkTS thread. `restore()` restores the entry point and releases hook references. Pending async replacements keep their call contexts until they finish.

## Runtime compatibility

- The bridge checks function layouts at runtime and preserves the original implementation in a clone. Constructors retain `new.target`, the prototype and static properties.
- Each runtime processes its own microtasks. Promise settlement notifies the other runtime directly. Script unload and `Ark.dispose()` revoke pending callbacks.
- `ark.deopt()` depends on the interpreter entry point. If the bridge cannot identify it, the call fails with `deopt is not supported on this runtime`.
- The bridge reads module information from loaded Panda files and validates the runtime layout before returning record names.

## Known limitations

### Function types and hook coverage

| Function type | Coverage |
| --- | --- |
| Ordinary ArkTS and JavaScript methods | Supported on recognized runtime layouts. |
| Native NAPI functions | Tested with `@ohos.systemDateTime.getCurrentTime` and `@ohos.util.getErrorString`. Coverage varies by function. |
| Bound functions | Unsupported on both tested emulators. |
| Callable proxies | Unsupported. The empty-handler proxy failed layout validation on both emulators. |
| Built-ins | The tested `Math.abs` and `Array` functions failed layout validation. |
| Getters and setters | Property lookup reads the value. The API has no accessor selector. The native `__proto__` accessors failed validation. Custom accessors remain untested. |
| Constructors | Supported layouts preserve the prototype, static properties and `new.target`. |
| Promise-returning functions | Supported for the function types above that accept hooks, including async replacements. |

System APIs can be ArkTS wrappers, native NAPI functions or other callables. Support depends on the individual function.

### Other limitations

- The AOT compiler may inline a method. In that case, deoptimization applies to the caller.
- Hooks preserve the function object's shape and affect only calls that pass through the function entry.
- `ark.modules()` includes loaded Panda files and the current module. A complete list requires installation metadata from the bundle manager.
- `Ark.performNow()` requires the ArkTS thread, as in a perform or hook callback. Other threads get `Ark.performNow must be called on the ArkTS thread`.
- The bridge supports the main ArkTS engine. Worker engines are unsupported.
- On unknown runtime layouts, `ark.records()` reports `Record enumeration is not supported on this runtime build`. `ark.modules()` remains available.
