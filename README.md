# frida-arkts-bridge

> 需要配合 [frida-hmos](https://github.com/hx1997/frida-hmos) 使用：frida-hmos 提供
> HarmonyOS 上的 Frida 运行时（frida-server / Gadget），本项目在其之上提供 ArkTS
> 运行时桥接。

给 [Frida](https://frida.re) 用的 ArkTS（OpenHarmony / HarmonyOS）运行时桥接。纯 JavaScript，
无客户端、无 RPC、无需在目标应用里预注册；把脚本加载进应用进程后，就能在 ArkTS 线程上：

- 按模块路径加载模块、枚举导出
- 读写属性、构造对象、调用实例/静态方法
- 在宿主与 ArkTS 之间双向转换基本值
- 以**方法入口**为单位安装 hook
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
  values.js     值转换与 ArkReference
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
  // 1. 先看运行时里有什么，不用猜 moduleInfo / path
  console.log(ark.bundleName());      // 'com.example'
  console.log(ark.modules());         // ['entry']
  const records = ark.records('entry');
  console.log(records);               // ['entry/src/main/ets/pages/Model', ...]

  // 2. 用发现到的模块名和 record 名加载模块
  const Model = ark.module('entry',
    records.find((name) => name.endsWith('/Model')));

  // 3. 取导出（类/函数/对象）
  const Probe = ark.use(Model, 'Probe');

  // 4. 构造与调用
  const probe = ark.construct(Probe, 5);
  console.log(ark.call(probe, 'add', 7)); // 12

  // 5. 方法入口 hook：缓存引用也会被覆盖
  const cached = ark.property(probe, 'add');
  const hook = ark.hook(probe, 'add', (call) => {
    const original = call.callOriginal(call.args[0]);
    return original + 1000;
  });
  console.log(ark.invoke(cached, probe, 7)); // 1012

  // 6. 恢复
  await hook.restore();
});
```

系统 API 也可以通过模块标识加载。下面以 `@ohos.systemDateTime.getCurrentTime` 为例，
枚举方法、取得函数引用并安装 hook。替换回调调用原实现并返回原来的 ArkTS Promise。

```js
let systemDateTime;
let timeHook;

Ark.perform((ark) => {
  systemDateTime = ark.module(ark.moduleName(), '@ohos.systemDateTime');
  console.log(ark.methods(systemDateTime)); // 包含 getCurrentTime

  const getCurrentTime = ark.property(systemDateTime, 'getCurrentTime');
  console.log(ark.invoke(getCurrentTime, systemDateTime, false)); // Frida Promise
  getCurrentTime.release();

  timeHook = ark.hook(systemDateTime, 'getCurrentTime', (call) => {
    console.log('getCurrentTime args:', call.args);
    return call.callOriginal(...call.args);
  });
  return ark.call(systemDateTime, 'getCurrentTime', false); // 触发 hook
}).then((time) => {
  console.log(time); // Promise 兑现的时间值
  return timeHook.restore();
})
  .then(() => systemDateTime.release())
  .catch(console.error);
```

`Ark.perform` 返回 Promise；回调在目标 ArkTS 线程上、在一个 handle scope 内执行，
因此可以直接调用 napi 能力，不需要额外的加锁或调度。已经在 ArkTS 线程上时，
可以用同步的 `Ark.performNow` 直接执行（见下方 API 表）。

## 如何填写 moduleInfo 与 path

> 不熟悉方舟的模块、导出、命名空间、record 这些概念？先读
> [方舟运行时抽象模型速览](docs/arkts-model.md)。

`ark.module(moduleInfo, path)` 的两个参数对应应用包里的两层命名，第一次使用时最容易卡在这里。
现在可以先用接口从运行时直接查出来：

```js
Ark.perform((ark) => {
  ark.bundleName();       // 当前 bundleName，例如 'com.h7.sideapp'
  ark.moduleName();       // 当前模块名，例如 'entry'
  ark.modules();          // 运行时已加载的模块名，例如 ['entry']
  ark.records('entry');   // 该模块的全部 record 名，直接作为 path
});
```

- **moduleInfo**：完整形式是 `"<bundleName>/<moduleName>"`；`ark.module` 也接受只写
  `moduleName`，会自动补上当前 `bundleName`
- **path**：直接用 `ark.records(moduleName)` 返回的字符串，例如
  `entry/src/main/ets/pages/Model`

### 手工推导（接口不适用时）

`moduleInfo`：

- `bundleName`：应用包名，见工程的 `AppScope/app.json5`
- `moduleName`：HAP 模块名，见模块 `module.json5` 里的 `name`，常见是 `entry`

`path` 等于源文件相对工程根目录的路径（去掉扩展名，模块目录名在最前）：

| 源码文件 | path |
| --- | --- |
| `entry/src/main/ets/pages/Model.ets` | `entry/src/main/ets/pages/Model` |
| `library/src/main/ets/utils/Format.ets`（HAR/HSP） | `library/src/main/ets/utils/Format` |

ability 这类记录有时以 HAP 内布局命名，可以两种形式都试：
`entry/ets/entryability/EntryAbility` 或 `entry/src/main/ets/entryability/EntryAbility`。

已安装应用可以用 `hdc shell bm dump -n <bundleName>` 确认包名与模块名；
加载失败时 `ark.module` 会抛出 `load module <path>: ...`，里面带有实际尝试的路径。

### 限制

- 支持当前应用模块，以及当前应用可加载的系统 API 模块，例如 `@ohos.util`、
  `@ohos.systemDateTime`。跨应用模块尚未支持。
- `ark.modules()` 只包含运行时**已经加载**的 pandafile；
  `ark.records()` 需要运行时布局校验通过，失败会显式报错。

## API

在 `Ark.perform((ark) => ...)` 的 `ark` 作用域上：

| API | 说明 |
| --- | --- |
| `ark.module(moduleInfo, path)` | 加载模块，返回模块命名空间引用；`moduleInfo` 也可以只写模块名（自动补当前 bundleName） |
| `ark.use(namespace, name)` | 从已加载的命名空间取导出（类/函数/对象） |
| `ark.use(moduleInfo, path, name)` | 加载并取导出的简写；省略 `name` 返回命名空间；`moduleInfo` 同样支持只写模块名 |
| `ark.bundleName()` | 当前应用 bundleName（运行时 `JSNApi::GetBundleName`） |
| `ark.moduleName()` | 当前执行模块名（运行时 `JSNApi::GetModuleName`） |
| `ark.modules()` | 运行时已加载的模块名列表（另含当前模块） |
| `ark.records([moduleName])` | 列出某模块（默认当前模块）的全部 record 名，结果可直接作为 `ark.module` 的 `path` |
| `ark.property(object, name)` | 读属性（基本值直接返回，对象返回引用） |
| `ark.cast(value)` | 把值包装成引用（已是引用时原样返回） |
| `ark.retain(value)` | 同 `ark.cast`，返回持久引用 |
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
| `Ark.Reference` | 持久引用类型，跨回调传值用 |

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

桥接会探测并校验已适配的布局，仍依赖部分运行时内部结构：

- **JSFunction 布局**：在 8..96 字节范围内按指针对齐扫描。
  普通函数通过 `Method` 与对象入口的镜像关系定位；对 NAPI native 函数，校验
  Method 的 native 标志、函数的 NAPI 调用标志和可执行入口。
  hook 保留原函数对象的布局，只替换调用所需的字段；原函数通过运行时克隆保留，
  完整克隆大小由 HClass 确定。
  `getCurrentTime` 已在 6.0 / 7.0 模拟器及 arm64 真机验证 hook、调用原实现和 restore。
- **函数克隆**：通过运行时调试符号调用 `ObjectFactory::CloneJSFunction`，按原 HClass
  分配完整函数对象。构造适配同时使用对应 FunctionKind 的只读 native Method；
  缺少这些符号的运行时会显式报不支持。
- **Promise**：双向自动转换并保留往返对应关系。ArkTS → Frida 在完成时直接通知，
  不轮询。回调由 ArkTS 可撤销代理包裹，dispose / 正常脚本卸载会先撤销代理；
  卸载后才完成的任务不会进入已释放的 Frida 回调。两个运行时的微任务队列相互独立。
- **deopt**：运行时内部符号不导出，改为在 `libark_jsruntime.so` 的可执行段里扫描三个函数的
  机器码特征（`JSThread::GetCurrent`、`Method::ClearAOTStatusWhenDeopt`、
  `JSFunctionBase::ClearCompiledCodeFlags`），再验证 `JSThread` 里保存的解释器桥入口
  落在 `stub.an` 的 `r-x` 段。未知构建会显式报 `deopt is not supported on this runtime`。
- 模块定位优先 `Process.getModuleByName`，失败时枚举模块，再回退到
  `/system/lib64/platformsdk`、`/system/lib64`。
- **模块/记录枚举**：通过导出符号 `JSPandaFileManager::GetInstance`
  定位已加载 pandafile 容器，再用“哈希表形状 + 描述串相等 + abc 文件大小”三重不变式
  确定 `JSPandaFile` 布局；record 名由导出的 `GetRecordNameWithBundlePack` 产出，
  并转换成两个版本都接受的源码路径形式（去掉 `&` 包裹）。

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
- `ark.records()` 会调用运行时内部函数，调用前先用不变量验证 `JSPandaFile` 布局
  （哈希表形状、描述串与键相等、abc 头大小、方法表范围、前 64 个 method id 能解析出
  至少两个合法 record 名）；不满足时显式抛
  `Record enumeration is not supported on this runtime build`，不会拿错误 id 调运行时，
  此时 `ark.modules()` 仍可用
