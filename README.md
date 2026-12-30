# frida-arkts-bridge

**简体中文** · [English](README.en.md)

[![GitHub Stars](https://img.shields.io/github/stars/hx1997/frida-arkts-bridge)](https://github.com/hx1997/frida-arkts-bridge/stargazers)
![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?logo=javascript&logoColor=black)
[![License: MIT](https://img.shields.io/badge/license-MIT-238636)](LICENSE)

> 需要配合 [frida-hmos](https://github.com/hx1997/frida-hmos) 使用：frida-hmos 提供
> HarmonyOS 上的 Frida 运行时（frida-server / Gadget），本项目在其之上提供 ArkTS
> 运行时桥接。

给 [Frida](https://frida.re) 用的 ArkTS（OpenHarmony / HarmonyOS）运行时桥接。纯 JavaScript，
无客户端、无 RPC、无需在目标应用里预注册；把脚本加载进应用进程后，就能在 ArkTS 线程上：

- 按模块路径加载模块、枚举导出
- 读写属性、构造对象、调用实例/静态方法
- 在 Frida 与 ArkTS 之间双向转换基本值、BigInt、二进制视图、Date/RegExp 和 Promise
- 通过纯 NAPI 安全内省对象结构与快照（`inspect` / `dump`，不触发 getter）
- 提供可撤销回调与接口代理（`callback` / `createProxy`）、活体实例枚举（`choose`）、自动句柄作用域与 `$` 前缀 Proxy 包装
- hook ArkTS 方法和构造函数，调用原实现并恢复
- 对 AOT 编译的方法做方法级 deopt，把入口交还解释器

## 目录结构

```
src/
  index.js      入口：组装全局 Ark（perform/dispose）
  scheduler.js  在 ArkTS 线程上调度（thread-safe function + 启动就绪检测）
  state.js      调度与生命周期共享状态
  enumerate.js  已加载模块与 record 枚举
  native.js     napi 与运行时导出绑定
  errors.js     napi 状态检查与异常提取
  handles.js    Ark.perform 自动句柄作用域跟踪
  values.js     值转换（基本值/BigInt/二进制/Date/RegExp）与 ArkReference
  callbacks.js  可撤销回调（ark.callback）与接口代理（ark.createProxy）
  choose.js     基于官方 RawHeapDump 的活体实例枚举（ark.choose）
  inspect.js    纯 NAPI 安全对象内省（inspect）与数据快照（dump）
  wrap.js       `$` 前缀隔离的 ArkTS 对象 Proxy 包装
  layout.js     JSFunction 布局探测、快照/移植
  clone.js      运行时函数克隆与 native Method 查找
  hook.js       方法/构造 hook、原实现调用与异步上下文
  promise.js    Promise 双向转换和生命周期
  promise-observer.js  完成通知与可撤销回调
  deopt.js      AOT→解释器桥的发现与 deopt
  scope.js      perform 回调里的 `ark` 作用域（模块/调用/hook）
  backtrace.js  栈回溯（运行时 Error 栈 / libunwinder 同步栈 + 异步栈）
docs/
  arkts-model.md  方舟抽象模型速览（模块/导出/命名空间/record）
build.js        无依赖打包脚本
```

## 构建

```bash
node build.js          # 生成 dist/arkts.js
```

`build.js` 会把 `src/` 下的 CommonJS 模块内联成一个 IIFE，不依赖 npm 包。
也可以用 frida-compile 直接编译 `src/index.js`。

## 接入 Frida

### 方式一：命令行加载

把构建产物作为脚本加载到目标进程（Gadget 或 frida-server 均可）。

附加到已运行的应用：

```bash
hdc shell "/data/local/tmp/frida-server -l 127.0.0.1:27052"
hdc fport tcp:37052 tcp:27052
frida -H 127.0.0.1:37052 -p $(hdc shell pidof com.example.app) -l dist/arkts.js
```

spawn 模式需要 root（`hdc shell whoami` 为 `root`）；OpenHarmony 7.0 还需要先关闭
appspawn 预加载并重启 appspawn：

```bash
hdc shell param set persist.appspawn.preload false
hdc shell 'kill -9 $(pidof appspawn)'
```

之后就可以 spawn：

```bash
frida -H 127.0.0.1:37052 -f com.example.app -l dist/arkts.js
```

spawn 时脚本加载阶段运行时可能还没就绪，`Ark.perform` 会自动排队，等 ArkTS
主循环启动后再执行，不需要在脚本里手动等待。

已在 6.0 / 7.0 x86_64 模拟器验证 frida-server attach、spawn，
在 arm64 真机验证 Gadget attach。

### 方式二：作为 Gadget 脚本

在 `frida-gadget.config` 里把脚本配置为启动脚本，或通过会话 `script.load()` 加载
`dist/arkts.js`：

```bash
hdc fport tcp:37042 tcp:27042
frida -H 127.0.0.1:37042 -n Gadget -l dist/arkts.js
```

桥接不要求应用做任何配合，也不需要预先在 ArkTS 侧注册回调。

### 方式三：嵌入自己的 agent

```js
require('./dist/arkts.js');   // 定义 globalThis.Ark
Ark.perform((ark) => { /* ... */ });
```

## 快速开始

```js
Ark.perform(async (ark) => {
  // 1. 先看运行时里有什么，不用猜 path / moduleInfo
  console.log(ark.bundleName());      // 'com.example'
  console.log(ark.modules());         // ['entry']
  const records = ark.records('entry');
  console.log(records);               // ['entry/src/main/ets/pages/Model', ...]

  // 2. 加载模块并取导出（返回的对象引用默认已包装为 `$` 前缀 Proxy，可直接调方法）
  const Model = ark.load(
    records.find((name) => name.endsWith('/Model')));
  const Probe = ark.use(Model, 'Probe');

  // 3. 构造、直接调用方法与安全快照（也兼容显式 ark.construct / ark.call）
  const probe = Probe.$new(5);
  console.log(probe.add(7));          // 12
  console.log(probe.$dump());         // 安全对象快照（不触发 getter）

  // 4. 方法入口 hook：缓存引用也会被覆盖
  const cached = probe.$get('add');
  const hook = probe.$hook('add', (call) => {
    const original = call.callOriginal(call.args[0]);
    return original + 1000;
  });
  console.log(ark.invoke(cached, probe, 7)); // 1012

  // 5. 恢复（回调内临时句柄在 perform 结束后自动释放）
  await hook.restore();
});
```

系统 API 也可以通过模块标识加载。下面以 `@ohos.systemDateTime.getCurrentTime` 为例，
枚举方法、直接调用并安装 hook；替换回调调用原实现并返回原来的 ArkTS Promise。

```js
let systemDateTime;
let timeHook;

Ark.perform((ark) => {
  systemDateTime = ark.retain(ark.load('@ohos.systemDateTime'));
  console.log(systemDateTime.$methods()); // 包含 getCurrentTime

  timeHook = systemDateTime.$hook('getCurrentTime', (call) => {
    console.log('getCurrentTime args:', call.args);
    return call.callOriginal(...call.args);
  });
  return systemDateTime.getCurrentTime(false); // 触发 hook，自动转为 Frida Promise
}).then((time) => {
  console.log(time); // Promise 兑现的时间值
  return timeHook.restore();
})
  .then(() => systemDateTime.$release())
  .catch(console.error);
```

需要向 ArkTS 传入回调函数或监听器对象时，使用 `ark.callback` 和 `ark.createProxy`
（底层基于 `Proxy.revocable`，释放或脚本卸载后自动撤销，不会留下悬空 native 回调）：

```js
Ark.perform(async (ark) => {
  // 1. ark.callback：把 Frida 函数传给 ArkTS（支持同步与 async 返回 Promise）
  const mapper = ark.callback((x, i) => x * 10 + i);
  console.log(ark.cast([1, 2, 3]).map(mapper)); // [10, 21, 32]

  const onResult = ark.callback(async (n) => n * 2);
  const PromiseCtor = ark.global().$get('Promise');
  const value = await ark.cast(PromiseCtor.resolve(21)).$invoke('then', onResult);
  console.log(value); // 42

  // 2. ark.createProxy：构造鸭子类型监听器/接口代理对象传给系统或业务 API
  const listener = ark.createProxy({
    tag: 'frida-listener',
    onEvent(code, msg) {
      console.log('event:', code, msg);
      return true;
    }
  });
  // 若需跨 perform 持续接收回调，调用 ark.retain(listener) 保活，用完后 await listener.release()
  console.log(ark.call(listener, 'onEvent', 200, 'ready')); // true

  // 3. ark.choose：按类名或模块导出枚举堆上活体实例（对齐 Java.choose 风格）
  // 写法一：按类名匹配（可找到内置类、未导出内部类和 @Component struct）
  ark.choose('Index', {
    onMatch(instance) {
      console.log(instance.$className, instance.$dump());
      // 返回 'stop' 可提前终止枚举
    },
    onComplete() {
      console.log('choose done');
    }
  });

  // 写法二：按模块路径 + 导出名精确定位（避免不同模块同名类冲突）
  ark.choose('entry/src/main/ets/pages/Model', 'Probe', {
    includeSubclasses: true,
    onMatch(instance) {
      console.log(instance.add(1));
    }
  });
});
```

`Ark.perform` 返回 Promise；回调在目标 ArkTS 线程上、在一个 handle scope 内执行，
因此可以直接调用 napi 能力，不需要额外的加锁或调度。返回的对象引用默认已包装为 `$` 前缀
Proxy（`obj instanceof Ark.Reference` 仍为 `true`）：非 `$` 属性直接转发为 ArkTS 方法调用，
`$` 前缀用于桥接元操作（如 `$get`、`$set`、`$dump`、`$new`、`$hook`、`$release`），需要裸
`ArkReference` 时可调用 `ark.unwrap(obj)` 或 `obj.$unwrap()`。已经在 ArkTS 线程上时，
可以用同步的 `Ark.performNow` 直接执行（见下方 API 表）。

## 如何填写 path 与 moduleInfo

> 不熟悉方舟的模块、导出、命名空间、record 这些概念？先读
> [方舟运行时抽象模型速览](docs/arkts-model.md)。

`ark.load(path, [moduleInfo])` 底层统一调用 `napi_load_module_with_info(env, path, module_info)`：

```js
Ark.perform((ark) => {
  ark.bundleName();       // 当前 bundleName，例如 'com.h7.sideapp'
  ark.moduleName();       // 当前模块名，例如 'entry'
  ark.modules();          // 运行时已加载的 HAP/HSP 模块名，例如 ['entry']
  ark.records('entry');   // 该模块的全部 record 名，直接作为 path
});
```

- **path**：要加载的模块标识符（与 ArkTS `import ... from '<path>'` 对应）：
  - 应用源码 record：直接用 `ark.records(moduleName)` 返回的字符串，例如 `entry/src/main/ets/pages/Model`
  - 系统 API 模块：例如 `@ohos.deviceInfo`、`@ohos.systemDateTime`
  - HAR / HSP / ohpm 包名：例如 `har_name`、`hsp_name`、`@ohos/axios`
  - 应用 Native `.so` 模块：例如 `libentry.so`
- **moduleInfo（可选）**：宿主 HAP/HSP 上下文，完整形式是 `"<bundleName>/<moduleName>"`，也接受只写 `moduleName`（自动补当前 `bundleName`）。
  - 省略时：系统 API（`@ohos.*` / `@system.*` / `@arkts.*` / `@kit.*`）传 `NULL`；应用 record 会按路径首段匹配已加载的 HAP/HSP，否则默认使用当前 HAP（`bundleName/moduleName`）。
  - 加载 **HAR / HSP / ohpm 包** 或 **应用 Native `.so`** 时，若需显式指定，填**引用它的宿主 HAP（或 HSP）**的 `moduleInfo`（通常是 `'entry'` 或 `'com.example.app/entry'`）。

### 手工推导（接口不适用时）

`moduleInfo`：

- `bundleName`：应用包名，见工程的 `AppScope/app.json5`
- `moduleName`：宿主 HAP/HSP 模块名，见模块 `module.json5` 里的 `name`，常见是 `entry`

`path` 等于源文件相对工程根目录的路径（去掉扩展名，模块目录名在最前）：

| 目标类型 | `path` 示例 | `moduleInfo` |
| --- | --- | --- |
| HAP 源码文件 (`entry/src/main/ets/pages/Model.ets`) | `entry/src/main/ets/pages/Model` | 可省略，或 `'entry'` / `'bundleName/entry'` |
| HAR / HSP 源码或包名 | `library/src/main/ets/utils/Format` / `har_name` / `hsp_name` | 宿主 HAP/HSP（如 `'entry'`） |
| ohpm 依赖包 | `@ohos/axios` | 宿主 HAP/HSP（如 `'entry'`） |
| 应用 Native 模块 | `libentry.so` | 宿主 HAP/HSP（如 `'entry'`） |
| 系统 API | `@ohos.deviceInfo` | 可省略（传 `NULL`） |

ability 这类记录有时以 HAP 内布局命名，可以两种形式都试：
`entry/ets/entryability/EntryAbility` 或 `entry/src/main/ets/entryability/EntryAbility`。

已安装应用可以用 `hdc shell bm dump -n <bundleName>` 确认包名与模块名；
加载失败时 `ark.load` 会抛出 `load module <path>: ...`，里面带有实际尝试的路径。

### 限制

- 支持当前应用模块，以及当前应用可加载的系统 API 模块，例如 `@ohos.util`、
  `@ohos.systemDateTime`。跨应用模块尚未支持。
- `ark.modules()` 只包含运行时**已经加载**的 pandafile；
  `ark.records()` 需要运行时布局校验通过，失败会显式报错。

## API

在 `Ark.perform((ark) => ...)` 的 `ark` 作用域上：

| API | 说明 |
| --- | --- |
| `ark.load(path, [moduleInfo])` | 通过 `napi_load_module_with_info` 加载系统 API（`@ohos.*`）、应用 record、HAR/HSP/ohpm 包或应用 `.so`，返回模块命名空间引用；省略 `moduleInfo` 时自动推断 |
| `ark.global()` / `ark.getContext()` | 获取 `globalThis` 引用 / 调用 `globalThis.getContext()` |
| `ark.apiVersion()` / `ark.osVersion()` | 读取 `@ohos.deviceInfo` 的 `sdkApiVersion` 与 `osFullName` |
| `ark.use(namespace, name)` | 从已加载的命名空间取导出（类/函数/对象） |
| `ark.use(path, name, [moduleInfo])` | 加载并取导出的简写；省略 `name` 返回命名空间；`moduleInfo` 可省略或只写模块名 |
| `ark.bundleName()` | 当前应用 bundleName（运行时 `JSNApi::GetBundleName`） |
| `ark.moduleName()` | 当前执行模块名（运行时 `JSNApi::GetModuleName`） |
| `ark.modules()` | 运行时已加载的 HAP/HSP 模块名列表（另含当前模块） |
| `ark.records([moduleName])` | 列出某模块（默认当前模块）的全部 record 名，结果可直接作为 `ark.load` 的 `path` |
| `ark.property(object, name)` | 读属性（基本值直接返回，对象返回默认包装后的引用） |
| `ark.cast(value)` | 把值包装成默认代理引用（已是包装引用时原样返回） |
| `ark.retain(value)` | 从当前 `Ark.perform` 句柄作用域中保留引用/回调/代理，避免回调结束时被自动释放 |
| `ark.wrap(value)` / `ark.unwrap(value)` | 确保值为 `$` 前缀隔离的 Proxy 包装 / 解包获取底层裸 `ArkReference`；所有桥接返回的对象引用默认已自动 wrap（`$get`/`$set`/`$inspect`/`$dump`/`$new`/`$super`/`$readBytes`/`$writeBytes`/`$hook`/`$retain`/`$release`/`$unwrap`/`$ref`，非 `$` 属性直接转发 ArkTS 方法调用） |
| `ark.inspect(object, [options])` | 沿原型链安全枚举成员元数据（不触发 getter），支持 `ownOnly`/`offset`/`limit`/`maxStringBytes`/`maxDepth` |
| `ark.dump(object, [options])` | 递归导出安全数据快照（不触发 getter，处理循环引用、BigInt、二进制预览、Date 与截断预算） |
| `ark.readBytes(object, [offset, length])` / `ark.writeBytes(object, data, [offset])` | 原地读写 ArkTS `ArrayBuffer`/`TypedArray`/`DataView` 字节 |
| `ark.callback(fn, [name])` | 把 Frida 函数包装为基于 `Proxy.revocable` 的可撤销 ArkTS 回调（支持 async 返回 Promise） |
| `ark.createProxy(spec)` | 构造带可撤销方法的 ArkTS 接口/监听器代理对象 |
| `ark.choose(className, callbacks)` / `ark.choose(path, name, callbacks)` | 枚举堆上可达的活体实例（底层通过官方 `DFXJSNApi::DumpHeapSnapshot` 同步二进制模式 + `ArkValueToNapiValue` 转正）。单字符串按原型链 `constructor.name` 匹配（可枚举未导出类与 `@Component`），双字符串按 `ark.use(path, name)` 精确 `instanceof` 匹配；接收 `{ onMatch(instance), onComplete(), includeSubclasses, limit, gc, moduleInfo }`，`onMatch` 返回 `'stop'` 可提前结束 |
| `ark.backtrace([mode])` | `'raw'`（默认）返回运行时 `Error` 的原始栈文本与帧；`'symbols'` 用 libunwinder 展开当前线程并格式化，必要时追加异步栈 |
| `ark.names(object)` | 枚举属性名（模块命名空间也能枚举） |
| `ark.methods(object)` | 枚举实例方法（沿原型链） |
| `ark.statics(type)` | 枚举静态方法 |
| `ark.construct(type, ...args)` | `new type(...args)` |
| `ark.call(receiver, name, ...args)` | 调用实例方法；ArkTS Promise 自动转换成 Frida Promise |
| `ark.invoke(fn, receiver, ...args)` | 以 `receiver` 为 `this` 调用一个函数引用（常用于事先缓存的函数） |
| `ark.set(receiver, name, value)` / `ark.delete(receiver, name)` | 写/删属性 |
| `ark.hasOwn(receiver, name)` | 是否是自有属性 |
| `ark.hook(receiver, name, replacement)` | 安装方法或构造入口 hook；支持异步替换回调，返回 `{ restore() }` |
| `ark.deopt(fn)` | 对 AOT 方法做方法级 deopt；非 AOT 返回 `false` |

全局：

| API | 说明 |
| --- | --- |
| `Ark.perform(fn)` | 在 ArkTS 线程上执行，回调收到 `ark` 作用域；返回 Promise；spawn 时会等到运行时就绪 |
| `Ark.performNow(fn)` | 已在 ArkTS 线程上时同步执行并返回结果；其他线程调用会抛错 |
| `Ark.isMainThread()` | 当前线程是否就是 ArkTS 主线程 |
| `Ark.available` | 运行时 env/vm 是否已就绪（spawn 早期为 `false`） |
| `Ark.retain(ref)` | 保留一个 ArkTS 引用（已 dispose 后不可用） |
| `Ark.backtrace([mode])` | `'raw'` / `'symbols'`，返回 `{ mode, source, text, frames }`；`raw` 只能在 ArkTS 线程调用，`symbols` 在任意线程展开当前线程 |
| `Ark.modules()` | 同步返回已加载模块名列表，REPL 可直接看到结果 |
| `Ark.records(moduleName)` | 同步返回模块的 record 名列表，需显式指定模块 |
| `Ark.dispose()` | 拒绝未完成桥接任务、清理引用并等待调度句柄 finalize（需先 restore 所有 hook） |
| `Ark.describe()` | env/vm/hook 计数、pending、running、主线程 id 的快照 |
| `Ark.Reference` / `Ark.Callback` / `Ark.Proxy` | 持久引用、可撤销回调与接口代理类型；`Ark.perform` 回调内新建但未返回/未 `retain` 的句柄会在回调结束时自动释放 |

### hook 回调

`replacement` 收到一个调用上下文：

```js
{
  env,                  // 当前 napi env
  receiver,             // 当前回调内有效的原生 this
  newTarget,            // 构造调用的原生 new.target；普通调用为 null
  args,                 // 已转换的参数数组
  callOriginal(...args) // 调原实现（内部用克隆对象，不会破坏当前调用）
}
```

返回值会被转换回 ArkTS，Frida Promise 也会转换成 ArkTS Promise；抛出的同步异常和异步拒绝
会传播给调用方。`callOriginal` 在异步阶段调用时会通过调度器回到 ArkTS 线程。
`restore()` 恢复入口并释放 hook 引用，已开始的异步替换保留自己的调用上下文直到结束。

## 版本自适应

- **函数与构造调用**。桥接库在运行时检查函数布局，用克隆保留原实现。构造调用保留 `new.target`、原型和静态属性。
- **Promise**。两个运行时各自处理微任务。Promise 完成时直接通知另一端，脚本卸载或调用 `Ark.dispose()` 时撤销待执行的回调。
- **AOT**。`ark.deopt()` 依赖当前运行时的解释器入口。无法识别时会报 `deopt is not supported on this runtime`。
- **模块与 record**。桥接库从已加载的 Panda 文件读取模块信息，校验运行时布局后返回 record 名。

## 已知限制

### 函数类型与 hook 覆盖

| 函数类型或调用形式 | 当前支持情况 |
| --- | --- |
| 已验证布局的普通 ArkTS/JS 方法 | 支持方法入口 hook、调用原实现和 restore |
| NAPI native 函数 | 支持已验证布局；`@ohos.systemDateTime.getCurrentTime`、`@ohos.util.getErrorString` 已实测通过，其他 API 需具体验证 |
| `bind()` 返回的函数 | 尚未支持；6.0 / 7.0 模拟器均被布局校验拒绝 |
| 可调用 Proxy | 尚未支持；空 handler 包装函数的样本在两个模拟器均被布局校验拒绝 |
| 特殊内建函数 | 尚未通用适配；`Math.abs`、`Array` 构造函数的样本被布局校验拒绝 |
| getter/setter | 当前接口未提供访问器选择；按属性名 hook 会读取属性值。通过属性描述符取得的原生 `__proto__` getter/setter 也被布局校验拒绝；应用自定义访问器函数尚未验证 |
| 构造调用 `new` | 支持已验证函数布局的构造 hook，保留 `new.target`、原型及静态属性；桥接侧用 `ark.construct()` 触发构造。特殊内建构造函数仍未通用适配 |
| 返回 Promise 的函数 | 在上述已支持的函数类型范围内支持 hook；Promise 双向自动转换，替换回调也可以是 async 函数 |

系统模块导出可能是 ArkTS 包装函数、NAPI native 函数或其他 callable 类型，支持范围应按
具体函数判断。

### 其他限制

- AOT 编译器若把被调方法内联进调用者，改写被调函数入口不会生效；需要改为 deopt 调用者
- hook 保留原函数对象形状，只替换经验证的调用字段；只对经过函数入口的调用生效
- `ark.modules()` 只能看到运行时**已经加载**的 pandafile（以及当前模块），
  未加载模块不在运行时里；完整模块列表需要 BMS/安装信息，不属于本桥接范围
- `Ark.performNow()` 只能在 ArkTS 线程上调用（perform 回调或 ArkTS hook 回调内），
  其他线程会抛 `Ark.performNow must be called on the ArkTS thread`
- 桥接目前只接管了主 ArkTS 引擎，worker 线程不在支持范围内
- 当前运行时的布局无法识别时，`ark.records()` 会报
  `Record enumeration is not supported on this runtime build`，`ark.modules()` 仍可用
