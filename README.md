# frida-arkts-bridge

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
  scheduler.js  在 ArkTS 线程上调度（uv_async + napi callback 播种）
  native.js     napi/libuv/运行时导出绑定
  errors.js     napi 状态检查与异常提取
  values.js     值转换与 ArkReference
  layout.js     JSFunction 布局探测、快照/移植
  deopt.js      AOT→解释器桥的发现与 deopt
  scope.js      perform 回调里的 `ark` 作用域（模块/调用/hook）
dist/
  arkts.js      构建产物（IIFE，定义 globalThis.Ark）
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

把构建产物作为脚本加载到目标进程（Gadget 或 frida-server 均可）：

```bash
frida -U -f com.example.app -l dist/arkts.js --no-pause
# 或附加到已运行进程
frida -U com.example.app -l dist/arkts.js
```

### 方式二：作为 Gadget 脚本

在 `frida-gadget.config` 里把脚本配置为启动脚本，或通过会话 `script.load()` 加载
`dist/arkts.js`。桥接不要求应用做任何配合，也不需要预先在 ArkTS 侧注册回调。

### 方式三：嵌入自己的 agent

```js
require('./dist/arkts.js');   // 定义 globalThis.Ark
Ark.perform((ark) => { /* ... */ });
```

## 快速开始

```js
Ark.perform((ark) => {
  // 1. 加载模块（moduleInfo 一般是 "<bundle>/<module>"）
  const Model = ark.module('com.example/entry', 'entry/src/main/ets/pages/Model');

  // 2. 取导出（类/函数/对象）
  const Probe = ark.use(Model, 'Probe');   // 等价：ark.use('com.example/entry', '...', 'Probe')

  // 3. 构造与调用
  const probe = ark.construct(Probe, 5);
  console.log(ark.call(probe, 'add', 7)); // 12

  // 4. 方法入口 hook：缓存引用也会被覆盖
  const cached = ark.property(probe, 'add');
  const hook = ark.hook(probe, 'add', (call) => {
    const original = call.callOriginal(call.args[0]);
    return original + 1000;
  });
  console.log(ark.invoke(cached, probe, 7)); // 1012

  // 5. 恢复
  hook.restore().then(() => console.log(ark.invoke(cached, probe, 7))); // 12
});
```

`Ark.perform` 返回 Promise；回调在目标 ArkTS 线程上、在一个 handle scope 内执行，
因此可以直接调用 napi 能力，不需要额外的加锁或调度。

## 如何填写 moduleInfo 与 path

> 不熟悉方舟的模块、导出、命名空间、record 这些概念？先读
> [方舟运行时抽象模型速览](docs/arkts-model.md)。

`ark.module(moduleInfo, path)` 的两个参数对应应用包里的两层命名，第一次使用时最容易卡在这里。

两个参数都是字符串：`moduleInfo` 形如 `"com.example.myapp/entry"`，`path` 形如 `"entry/src/main/ets/pages/Model"`。

### moduleInfo：包名/模块名

- `bundleName`：应用包名，见工程的 `AppScope/app.json5`，例如 `com.example.myapp`
- `moduleName`：HAP 模块名，见模块的 `module.json5` 里的 `name`，常见是 `entry`
- 例：包名 `com.h7.sideapp` + 模块 `entry` → `"com.h7.sideapp/entry"`

### path：模块内的源文件记录路径

等于该 `.ets/.ts` 源文件**相对工程根目录**的路径，去掉扩展名，并把模块目录名放在最前面：

| 源码文件 | path |
| --- | --- |
| `entry/src/main/ets/pages/Model.ets` | `entry/src/main/ets/pages/Model` |
| `entry/src/main/ets/pages/Index.ets` | `entry/src/main/ets/pages/Index` |
| `library/src/main/ets/utils/Format.ets`（HAR/HSP） | `library/src/main/ets/utils/Format` |

入口 ability 这类记录有时以 HAP 内的布局命名，两种形式都值得先试：

| 运行时日志里出现的 abc | 对应的 path |
| --- | --- |
| `.../entry/ets/entryability/EntryAbility.abc` | `entry/ets/entryability/EntryAbility` |
| 同上（源码形式） | `entry/src/main/ets/entryability/EntryAbility` |

### 不确定时怎么查

1. **源码工程**：`bundleName` 取 `AppScope/app.json5`；`moduleName` 取模块 `module.json5` 的 `name`；
   `path` 按上面的规则从源文件路径推。页面/普通模块先试 `entry/src/main/ets/...`，ability 再试 `entry/ets/...`。
2. **已安装应用**：`hdc shell bm dump -n <bundleName>` 可确认包名与模块名；
   HAP 内 `ets/` 下是编译后的 abc，记录名与源码路径对应。
3. **运行时日志**：加载时 hilog 会打印实际执行的 abc，例如
   `execute module buffer with secure memory: /data/storage/el1/bundle/entry/ets/entryability/EntryAbility.abc`，
   把 `/data/storage/el1/bundle/` 前缀和 `.abc` 后缀去掉就是可用的 path。
4. **看报错**：加载失败时 `ark.module` 会抛出 `load module <path>: ...` 的错误，里面带有实际尝试的路径，
   据此调整大小写或前缀即可。

### 限制

- 只能加载**当前应用**的模块；跨应用、系统内部模块不在 `ark.module` 的能力范围内。
- 目前没有“列出应用全部模块/记录”的接口，调用方需要知道 `moduleInfo` 与 `path`；
  知道模块后，用 `ark.names(namespace)` 可以枚举该模块的全部导出。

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
| `ark.names(object)` | 枚举属性名（模块命名空间也能枚举） |
| `ark.methods(object)` | 枚举实例方法（沿原型链） |
| `ark.statics(type)` | 枚举静态方法 |
| `ark.construct(type, ...args)` | `new type(...args)` |
| `ark.call(receiver, name, ...args)` | 调用实例方法 |
| `ark.invoke(fn, receiver, ...args)` | 以 `receiver` 为 `this` 调用一个函数引用（常用于事先缓存的函数） |
| `ark.set(receiver, name, value)` / `ark.delete(receiver, name)` | 写/删属性 |
| `ark.hasOwn(receiver, name)` | 是否是自有属性 |
| `ark.hook(receiver, name, replacement)` | 安装方法入口 hook，返回 `{ restore() }` |
| `ark.deopt(fn)` | 对 AOT 方法做方法级 deopt；非 AOT 返回 `false` |

全局：

| API | 说明 |
| --- | --- |
| `Ark.perform(fn)` | 在 ArkTS 线程上执行，回调收到 `ark` 作用域 |
| `Ark.dispose()` | 关闭 uv handle 并拒绝未完成任务（需先 restore 所有 hook） |
| `Ark.describe()` | 当前 env/vm/hook 计数的快照 |
| `Ark.Reference` | 持久引用类型，跨回调传值用 |

### hook 回调

`replacement` 收到一个调用上下文：

```js
{
  env,                  // 当前 napi env
  receiver,             // 原生 this
  args,                 // 已转换的参数数组
  callOriginal(...args) // 调原实现（内部用克隆对象，不会破坏当前调用）
}
```

返回会被转换回 ArkTS 值；抛异常会作为 ArkTS 异常抛出。`restore()` 恢复入口与属性，
并释放内部引用。

## 版本自适应

桥接不绑定固定偏移：

- **JSFunction 布局**：在 8..96 字节范围内按指针对齐扫描，用
  “`Method` 指针 + `CodeEntry` 必须与对象内缓存入口相等” 的不变式定位 `Method` 偏移；
  拷贝长度由 `Method` 偏移 + 48 字节（CodeEntry…HomeObject）推出。6.0 / 7.0 均实测通过。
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

- AOT 编译器若把被调方法内联进调用者，改写被调函数入口不会生效；需要改为 deopt 调用者
- hook 基于对 JSFunction 对象前 80/72 字节的移植与恢复，只对经过函数入口的调用生效
- `ark.modules()` 只能看到运行时**已经加载**的 pandafile（以及当前模块），
  未加载模块不在运行时里；完整模块列表需要 BMS/安装信息，不属于本桥接范围
- `ark.records()` 会调用运行时内部函数，调用前先用不变量验证 `JSPandaFile` 布局
  （哈希表形状、描述串与键相等、abc 头大小、方法表范围、前 64 个 method id 能解析出
  至少两个合法 record 名）；不满足时显式抛
  `Record enumeration is not supported on this runtime build`，不会拿错误 id 调运行时，
  此时 `ark.modules()` 仍可用
