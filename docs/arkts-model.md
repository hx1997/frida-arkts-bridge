# 方舟运行时抽象模型速览

这份文档面向不熟悉 OpenHarmony / ArkTS 的读者，用来说明 bridge 的 API 名字背后对应哪些实体。
阅读时建议先分清两个层次：

- **语言层**：ArkTS / TypeScript / ES Module 的语义 —— 模块、导出、命名空间、类、方法。这是写代码的人看到的。
- **运行时层**：方舟（ArkCompiler）的实现 —— abc、record、`JSPandaFile`、`SourceTextModule`、
  OhmUrl、`JSFunction`、`Method`、napi env。这是进程里实际执行的东西。

bridge 同时接触两层：**API 语义按语言层设计，参数和底层的 hook/deopt 落在运行时层**。
两者不是一回事，但有一一对应关系，下面分别说明后再给出对照表。

```
源码 Model.ets
   │ 编译
   ▼
modules.abc ── record「entry/src/main/ets/pages/Model」── 执行 ──► SourceTextModule
                                                                     │ 暴露
                                                                     ▼
                                                      模块命名空间（语言层的对象）
```

## 语言层

### 模块与导出

ArkTS 使用 ES Module 语义，不是 CommonJS：

```ts
// Model.ets
export class Probe { ... }
export default Probe;
export function makeHidden(): Hidden { ... }
```

- 一个源文件就是一个**模块**（语言概念），有具名导出和一个 `default` 导出
- 没有 `module.exports`、`require` 那套 CommonJS 机制

### 模块命名空间

导入一个模块时，语言层得到的是一个**模块命名空间对象**：

- 只读、不可扩展、没有原型
- 属性就是导出名，可枚举；`default` 以字符串 `"default"` 出现
- 它属于语言层，不关心字节码怎么组织

### 类、导出与命名空间的关系

在 ArkTS（遵循 ES 语义）里，`class` 声明同时引入一个**类型**（编译期）和一个**值**（运行时）。
“类本身是一个值”说的就是后者：`Probe` 这个标识符在运行时绑定的是一个**构造函数对象**，
而不是像 Java 那样只由 ClassLoader 管理、代码里拿不到“类对象”的东西。

```ts
// Model.ets
export class Probe {
  static describe(): string { return 'probe'; }
  add(v: number): number { return v + 1; }
}
export default Probe;
```

于是：

- 模块导出的不是“类名”，而是这个名字绑定的**值**；`export class Probe` 等价于导出一个构造函数值
- 模块命名空间对象 `Model` 的属性 `Probe`，其值就是这个构造函数
- `typeof Probe === 'function'`；它可以被赋值、被当作参数、被缓存，和普通函数值没有区别

对应到 bridge：

| 写法 | 含义 |
| --- | --- |
| `ark.use(Model, 'Probe')` | 从命名空间取出 `Probe` 这个函数值 |
| `ark.construct(Probe, ...)` | 以该函数值作为构造函数执行 `new` |
| `ark.statics(Probe)` | 枚举构造函数自身的可调用属性（如 `describe`） |
| `ark.methods(instance)` | 沿实例的 `prototype` 链枚举方法（如 `add`） |

一句话：**模块 → 命名空间 → 导出名 → 值**；当导出的值恰好是类时，这个值就是构造函数，
静态成员是它的属性，实例方法在它的 `prototype` 上。

注意：「值」不等于「可以像普通函数那样直接调用」。`class` 构造器只能通过 `new` 使用
（`[[Construct]]`），直接 `Probe(...)`（`[[Call]]`）会抛错；普通函数/工厂函数则两种都可以，
`new` 普通函数时以构造出的对象（或函数自己返回的对象）为准。

对应到 bridge：

- `ark.invoke(fn, this, ...)` → `[[Call]]`，等价于 `fn.call(this, ...)`；对 class 构造器会失败
- `ark.construct(cls, ...)` → `[[Construct]]`，等价于 `new cls(...)`

## 运行时层

### 编译产物：abc 与 record

- ArkTS 编译为 **Panda 字节码**，打包进 `.abc` 文件（通常 `ets/modules.abc`）
- 一个源文件编译成 abc 里的一个 **record**：可以理解为字节码里的一个类，包含该文件的函数、
  类定义和导出表
- **record 名**默认是源文件相对工程根目录的路径去掉扩展名；开启 OhmUrl 规范化后，
  运行时内部用 `&<module>/src/main/<path>&` 形式表示

### 加载过程

1. 运行时把 abc 映射进内存，得到 `JSPandaFile`
2. 按名字找到 record，执行它，得到 `SourceTextModule`（ES 模块实例）
3. `SourceTextModule` 的导出表暴露出来，就是语言层的模块命名空间对象

### 三层「模块」的区分

「模块」这个词在方舟里至少有三个含义：

| 层 | 实体 | 例子 | bridge 里的角色 |
| --- | --- | --- | --- |
| 应用打包 | HAP 的 `module.json` `name` | `entry` | `moduleInfo` 的 `moduleName` |
| 运行时 | `.abc` 文件（`JSPandaFile`） | `entry/ets/modules.abc` | 加载单位，不直接暴露 |
| 运行时 | record（一个源文件的编译单元） | `entry/src/main/ets/pages/Model` | `path` 指向它 |
| 语言 | 模块 / 模块命名空间 | `import * as Model from './Model'` | `ark.load()` 的返回值 |

**HAP / HAR / HSP** 是打包层面的概念：

- HAP：安装运行单位，含 `module.json`、`ets/modules.abc`、`libs/`、`resources/`
- HAR：编译期静态依赖，源码/字节码打进使用方 HAP，运行时没有独立包
- HSP：运行时共享包，形态类似 HAP，可被多个 HAP 共享

## 两层如何对应

| 语言层 | 运行时层实体 | bridge API | 说明 |
| --- | --- | --- | --- |
| 模块 | record（在 `JSPandaFile` 中） | `ark.load(path, [moduleInfo])` | `path` 定位 record（或系统/包/native 模块）；执行后**返回语言层的命名空间引用** |
| 模块命名空间 | `SourceTextModule` 的导出表 | `ark.load()` 的返回值 | 只读、可枚举 |
| 导出（具名/default） | record 导出表里的条目 | `ark.use(ns, 'Probe')`、`ark.property` | |
| 导出名集合 | 命名空间的属性 | `ark.names(ns)` | 对应可枚举属性名 |
| 类 | 构造函数（`JSFunction`） | `ark.use` 得到的引用 | |
| `new Class(...)` | 构造函数调用 | `ark.construct(cls, ...)` | |
| 静态方法 | 构造函数上的属性 | `ark.statics(cls)` | |
| 实例方法 | `prototype` 链上的 `JSFunction` | `ark.methods(obj)`、`ark.call` | |
| 函数值（含缓存引用） | `JSFunction` 对象（`Method` + 代码入口） | `ark.invoke(fn, this, ...)`、`ark.hook` | hook 改的是运行时对象 |
| AOT 编译 | `Method` 的 AOT 位与代码入口 | `ark.deopt(fn)` | 纯运行时机制 |

关键的一点：**`ark.load()` 的输入是模块标识符（应用源码场景下 `path` 指向 record，也可为 `@ohos.*` 系统模块、HAR/HSP/ohpm 包名或应用 `.so`），输出是语言层对象（模块命名空间）**。所以「加载的是 record」和「返回模块命名空间」并不矛盾，它们分别描述输入和输出两侧。

## path 与 moduleInfo 的解析（运行时层细节）

`ark.load(path, [moduleInfo])` 最终调用 napi 的 `napi_load_module_with_info`，运行时侧逻辑在
`ecmascript/module/napi_module_loader.cpp`：

1. `moduleInfo`（如 `com.example.myapp/entry`）按第一个 `/` 切分，取后面部分作为**模块名**
   （`ModulePathHelper::GetModuleNameWithPath`），abc 路径拼成 `<moduleName>/ets/modules.abc`
2. 如果 `path` 以 `<moduleName>/src/main/` 开头（`PHYCICAL_FILE_PATH = "/src/main"`），
   就按物理文件路径翻译：去掉前缀得到例如 `ets/pages/Model`，再拼成 record 名：
   - 规范化 OhmUrl：`&entry/src/main/ets/pages/Model&`
   - 非规范化：`<moduleInfo>/<fileName>`
3. 否则把 `path` 当作 record 名/OhmUrl 直接加载，并做 OhM 规范化翻译
4. 找不到时报 `cannot find record '<path>' in basefileName <abc>` 之类的错误

因此同一份源码通常有两种可用的 `path`：

| 写法 | 形式 | 适用 |
| --- | --- | --- |
| 源码路径（推荐） | `entry/src/main/ets/pages/Model` | 页面、普通模块 |
| HAP 内布局 | `entry/ets/entryability/EntryAbility` | ability 等入口记录 |

`moduleInfo` 里的 `moduleName` 必须是**当前应用**的 HAP 模块名；跨应用不可加载。

## 术语表

### 语言层

| 术语 | 含义 |
| --- | --- |
| 模块（module） | 一个 `.ets/.ts` 源文件，ES Module 单位 |
| 导出（export） | 模块对外暴露的值，含具名导出与 `default` |
| 模块命名空间 | 导出组成的只读对象，属性名为导出名 |
| 类（class） | 构造函数值，含静态成员与原型上的实例方法 |
| 函数值 | 可调用的 JSFunction，可以被缓存、作为参数传递 |

### 运行时层

| 术语 | 含义 |
| --- | --- |
| bundleName | 应用包名，`AppScope/app.json5` / 设备上的 bundle 标识 |
| moduleName | HAP 模块名，`module.json` 的 `name` |
| HAP / HAR / HSP | 安装包 / 编译期依赖 / 运行时分包 |
| abc | Panda 字节码文件，运行时以 `JSPandaFile` 表示 |
| record | abc 内一个源文件的编译单元，名字来自源码路径 |
| OhmUrl | record 名/导入路径的规范化形式，`&<module>/src/main/...&` |
| SourceTextModule | 执行 record 后得到的 ES 模块实例 |
| EcmaVM | ArkTS 虚拟机实例 |
| JSThread | 执行 JS/ArkTS 的线程 |
| napi env | napi 接口拿到的环境句柄，绑定 VM/线程 |
| handle scope | napi 句柄的生命周期作用域 |
| JSFunction / Method | 函数对象及其方法元数据（代码入口、AOT 标志） |
| ArkReference | bridge 的持久引用，跨回调持有 ArkTS 值 |
