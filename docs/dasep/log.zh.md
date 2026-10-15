# DASEP 系统运行日志基础存储设计（LOG）

> **文档定位**：描述 DASEP 的**日志基础存储能力**——全局本地日志等级配置、按天目录的日志存储、统一日志收口。本文只定义"基础存储"，不覆盖完整日志框架（远程上报、结构化检索等见 §1.2）。
>
> **分层原则**：契约放 `dasep-common`，实现放 `dasep-storage`，宿主（`desktop` / `cli`）组装与拦截，插件只依赖契约、由宿主注入实例。
>
> **与其它文档的关系**：插件划分与数据边界以 `docs/dasep/plugin.zh.md` 为准；本文是其"日志存储"专项。
>
> **实现状态（勿当现状）**：`dasep-common` 已有 `getLogRoot()`；`LogLevel` / `ILogger` / `ILogEntry` / `ILogSink` / `ILogConfig` 与 `dasep-storage` 的 `FileLogStore` **尚未实现**，本文是待实现契约的权威定义。

---

## 1. 定位与范围

### 1.1 目标

- 提供**全局**本地日志等级阈值（本机全局生效），并支持**按 scope 覆盖**。
- 提供**按天目录 + 单文件大小上限**的日志存储。
- **统一收口**三类日志来源：开发手动写入、系统内部统一拦截、DSH（deepseek-harness）内核日志。
- 日志属于**可重建的排障数据**（C 类），允许清理、不影响业务主流程。

### 1.2 明确不是

| 不是 | 说明 |
|---|---|
| 不是完整日志框架 | 不做远程上报、不做结构化检索、不做归档压缩（`.gz`） |
| 不是 telemetry | 结构化遥测事件走 `telemetry_event`（db），见 §8 边界 |
| 不是 audit | 合规审计走 `audit_log`（db，不可清），见 §8 边界 |
| 不做内容级识别 | 日志层不识别/不脱敏内容，脱敏责任归 `dasep-vault.scrub()`，见 §8 |
| 不改造 DSH 内核 | 只**捕获**内核输出，不解析、不改写内核日志内容 |

---

## 2. 日志来源全景

```
                日志来源
   ┌────────────────┬────────────────┬────────────────┐
   开发手动写入      系统内部统一拦截      DSH 内核日志
   (插件/业务代码     (宿主引导层拦截:      (deepseek-harness
    logger.*() )     未捕获异常/rejection   运行期输出)
                      console、内核输出)
        │                 │                  │
        ▼                 ▼                  ▼
   ┌────────────────────────────────────────────┐
   │        单一收口：dasep-storage FileLogStore │  ← 按天目录/大小/等级/保留期，一处生效
   │         logs/<YYYY-MM-DD>/app.log           │
   │         logs/crash.log                      │
   └────────────────────────────────────────────┘
```

| 来源 | 写入通道 | scope | 说明 |
|---|---|---|---|
| **开发手动** | 插件调用注入的 `ILogger` | `<pluginId>`（如 `dasep-audit`） | 主通道，结构化、有归属 |
| **系统统一拦截** | 宿主拦截器转发 | `sys` | 无归属的杂散输出（异常堆栈、rejection、console） |
| **DSH 内核** | 宿主捕获 harness 输出 | `dsh` | 只读捕获，仅落盘供排障 |
| **前端（WebView）** | `dasep/log/write` RPC（见 §7.2） | `dasep-ui.*`（如 `dasep-ui.settings`） | UI 侧操作 / 配置 / 异常；前端无 fs、无 ctx，只能经 RPC 落盘 |

> **scope 只决定归属，不决定等级**。上表的 scope 是日志行上的来源标识（便于检索过滤），
> 等级过滤统一走全局阈值 `logging.level`——**没有按 scope 单独设阈值的能力**。
> 插件内部 `logger.child('worker')` 得到子 scope `dasep-audit.worker`，父子层级在日志里一眼可辨。

---

## 3. 分层落点

| 包 | 职责 | 内容 |
|---|---|---|
| **dasep-common**（契约层，零依赖） | 写日志契约 | `LogLevel` 枚举、`ILogger` 接口、`ILogConfig`、`ILogEntry`（含 `source` / `pid`）、`ILogSink`、`getLogRoot()`、常量 |
| `createFileLogger()`（dasep-common） | `ILogger` 实现（`FileLogger`）+ 工厂 | `createLogger()` / `createPluginLogger()` / `writeCrash()` / `previewLine()`。薄委托层，自身不做 IO、不做等级判定 |
| `dasep-storage`（实现层） | 日志基础存储 | `bootstrapLogger()` / `createFileLogStore()` + `FileLogStore`：按天目录、单文件大小上限、等级过滤、跨天/超限翻转、追加写、保留期与容量清理、同步崩溃通道。**不管日志从哪来，只负责落盘**；路径一律从 common `getLogRoot()` 获取 |
| **desktop / cli（宿主）** | 组装与拦截 | ① `bootstrapLogger(configStore)` 创建全局单例 sink + 根 logger；② 注册**系统统一拦截器**并转发到 sink；③ 用 `createPluginLogger(store, pluginId)` 造出 scope 固定的 logger 并注入插件 `ctx.dasepLogger`；④ 启动 DSH 子进程并接管其 stdout/stderr → `dsh` scope |
| **DSH（harness）** | 内核自身日志 | 不改造。harness 内部 `logRoot`（`.plugin-manager/logs`）保持自管；dasep 只捕获其运行期可见输出 |
| **插件** | 手动写 + 不碰存储 | 经注入的 `ctx.dasepLogger` 使用；**禁止**自己 new 文件句柄、禁止直连 storage |

**插件怎么拿 logger**（不新增插件侧任何依赖）：

```ts
// 宿主侧（host/log.ts setupHostLogging）：bootstrapLogger(configService, 'dasep-host')
// 造 sink + 宿主根 logger（scope = dasep-host），供 bootstrap / init / login / refresh 用。
const { store, logger } = await setupHostLogging(configDir)   // logger = 宿主/sys 用，scope=dasep-host

// 每个插件加载时（host/loader.ts）：包装 apply 在**插件子 ctx** 注入 scope=pluginId 的 logger
injectPluginLogger(childCtx, store, 'dasep-audit')   // 即 childCtx.dasepLogger = createPluginLogger(store, 'dasep-audit')

// 插件内：直接用，或派生子模块（scope 自动 = pluginId）
export function apply(ctx: Context) {
  ctx.dasepLogger?.info('已加载')              // scope = dasep-audit
  ctx.dasepLogger?.child('worker').debug('tick') // scope = dasep-audit.worker
}
```

> **实现注记**：宿主 `bootstrapLogger` 一次建全局 sink；`loader.ts` 加载每个插件时用
> `injectPluginLogger(childCtx, store, pluginId)` 在插件子 ctx 注入——因为 cordis
> `ctx.plugin()` 不返回插件子 ctx，只能包装插件 `apply` 在子 ctx 作用域内注入后转调原始 apply。
> 未装配日志（logStore 缺省）时插件 `ctx.dasepLogger` 保持 undefined，日志静默跳过（不伪造、不伪造 scope）。

`ctx.dasepLogger` 在 `cordis-augment.ts` 中声明为**可选**（单测 / 库模式下宿主未注入）。插件侧因此不引入 `dasep-storage` 依赖，只依赖 `dasep-common` 的 `ILogger` 类型。

> 插件 scope **必须**用 `createPluginLogger(store, pluginId)` 造，不要用根 logger 再 `.child(pluginId)`——后者会产出 `dasep.dasep-audit` 形态，与 §5.2 的 override 键口径脱节。

**拦截器放宿主，不放 storage。** 拦截逻辑（进程信号、子进程管道、console 重定向）依赖运行平台与生命周期；storage 保持零平台假设，可被 cli、单元测试复用。

---

## 4. 目录结构（按天 + 单文件上限）

```
~/.dasep\logs\                       ← getLogRoot()
├─ 2026-09-28\
│  ├─ app.log                       ← 当日主日志（基础版单一文件）
│  └─ app.1.log … app.N.log       ← 超限后的历史段（按序递增，最多保留 maxSegments 个，不压缩）
├─ 2026-09-27\
│  ├─ app.log
│  └─ app.1.log
├─ crash.log                       ← 进程级崩溃专用，见 §7
└─ current.txt                     ← 文本指针，内容为当天日期（如 2026-09-28）
```

- **按天建目录**是核心；等级 / scope 体现在**行内**：`[2026-09-28 10:00:00.123][INFO][dasep-audit] message`。
- **必须叠加单文件大小上限**——长跑进程在 `trace` 级别下单文件可涨到数 GB。超限后关闭当前句柄，将现有 `app.log` 按序**递增**为历史段（`app.1.log` 为最近一段、`app.2.log` 次之…），新开 `app.log`。段数上限 `maxSegments`（默认 5），超出丢弃最旧段。**不做 `.gz` 压缩**（压缩是 `dasep-janitor` 的后续能力）。
- **`current` 用纯文本指针文件 `current.txt`**，不用符号链接（Windows 创建 symlink 需管理员或开发者模式）。
- **权限**：POSIX 用 `0o700`；Windows 的 mode 位被忽略，需显式设 ACL（当前用户 + SYSTEM）。两者都只开放给当前登录用户。
- **行格式契约**（第一版固定，便于 grep/tail 与人工阅读）：
  | 项 | 约定 |
  |---|---|
  | 编码 | UTF-8 **无 BOM**（Windows 记事本直开不乱码） |
  | 换行 | `\n`（不随平台变 CRLF） |
  | 时间戳 | **本机本地时间** `YYYY-MM-DD HH:mm:ss.SSS`，24 小时制 |
  | 多行内容 | 首行带头；message 内的换行（堆栈）**原样透传**，不二次转义 |
  | 额外维度 | 行尾可选追加 `[pid=1234]`（子进程 / 多实例归因用） |

---

## 5. 全局本地日志等级配置

### 5.1 等级

`trace < debug < info < warn < error`

- 过滤在**写入层**（storage 内部）：低于阈值的条目不落盘。
- **崩溃条目走 bypass 通道**：§7 的 `uncaughtException` / `unhandledRejection`（scope=`sys`）**不受等级阈值限制**，强制同步落 `crash.log`。
- **bypass 只豁免等级阈值，不豁免总开关**：`logging.enabled=false` 时 `error` 与崩溃通道一并关闭。排障底线靠默认 `enabled=true` 保证。
  - 优先级：`enabled`（总开关）> `level`（阈值 + bypass）。

### 5.2 配置项

存储于 `config/app.json` 的 `logging` section（走 `IConfigStore` / JsonConfigStore）：

| 键 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `logging.enabled` | `boolean` | `true` | 总开关，优先级最高（见上） |
| `logging.level` | `'trace' \| 'debug' \| 'info' \| 'warn' \| 'error'` | `"info"` | **全局阈值**，所有 scope 共用（无 per-scope 覆盖） |
| `logging.maxFileSizeMb` | `number` | `32` | 单个 `app.log` 上限（MB），超限轮转 |
| `logging.maxSegments` | `number` | `5` | 每目录保留的历史段数，超出丢最旧 |
| `logging.retentionDays` | `number` | `30` | 保留天数；`0` 表示不清理。由 janitor 水位任务消费 |
| `logging.captureConsole` | `boolean` | `true` | 是否拦截 `console.*`（**宿主层消费**，storage 不读） |

示例（JSON，与 `config.zh.md` 口径一致）：

```json
{
  "logging": {
    "level": "info",
    "maxFileSizeMb": 32,
    "maxSegments": 5,
    "retentionDays": 30,
    "captureConsole": true
  }
}
```

- **容错**：任何一项缺失或非法都只回落该项，不影响其余。数值越界**钳到区间边界**而非拒绝启动（`maxFileSizeMb` 1–4096、`maxSegments` 1–100、`retentionDays` 0–3650）；字符串 `"64"` 这类不当作有效配置，回落默认。默认值定义在 `LOG_STORE_DEFAULTS`。
- **未知键忽略**：配置文件里出现不认识的键（含旧版遗留的 `overrides`）一律忽略，不让一个陌生字段把日志整体搞坏。
- **稀疏**：`app.json` 可以只写用户真正改过的项；未写即用 `LOG_STORE_DEFAULTS` 兜底。详见 `config.zh.md` §5。
- **读取时机**：基础版 = 宿主启动时读一次；进阶 = 监听配置变更热更（`FileLogStore` 持有当前 `ILogConfig`，`setConfig()` 更新即生效）。
- **DSH 内核的量（已知取舍）**：§2 表里的 `dsh` 来源是只读捕获、不做内容过滤。过去文档要求给 `dsh` 单独配一个高于全局的阈值，**该能力随 `overrides` 一并移除**（移除原因：无任何消费方在用，留着只会让人误以为配了就生效）。现在 `level=debug` 会让 DSH 的输出量与 dasep 自身一同放大，**排障时按需调全局 `level`，不建议长期开 debug**。若日后确实需要，正确做法是给 DSH 捕获通道单独加闸门，而不是恢复 per-scope 配置。
- **多 Profile**：见 §6 第 6 条。

---

## 6. 核心实现要点（dasep-storage 内部）

1. **跨天翻转**：每次写前校验"当天目录/文件"是否存在，跨天（进程跨夜长跑）自动切到新目录——不能只在启动时建一次。日期取**本机本地时间**；`now()` 必须可注入（`createFileLogger({ clock })`），否则跨天与轮转无法写单测。
2. **大小轮转**：追加写时累计字节数，超 `maxFileSizeMb` 触发 §4 的段轮转。与跨天翻转共用同一个"当前目标"判定。
   - **先判后写**：写前先看「当前大小 + 本行字节数」是否超限，超了就先轮转再写，让**触发轮转的那一行成为新段首行**。
   - **越界段清扫**：`maxSegments` 被调小后（如 5 → 2），旧的 `app.3/4/5.log` 再无轮转会碰到。每次轮转后清扫 `n > maxSegments` 的残留段，保证段数连续、无空洞、不超限。
3. **句柄策略**：进程内持有"当日当前段文件句柄"，追加写，避免反复 open/close；写失败时**静默降级**（记录到内存 ring buffer，绝不把日志错误抛给业务主流程）。
4. **有界兜底**：ring buffer **上限 1000 条**，满则丢最旧。恢复后追加一行汇总（丢弃条数 + 丢弃时段），不做逐条回放。
5. **多进程竞争**：日志追加写没有锁。**只有宿主主进程持句柄**，插件与 DSH 子进程把日志事件发回宿主，由宿主统一写**同一份** `app.log`（行内带 `pid`）。不开"各子进程独立 scope 文件"（与 L-1 冲突）。
6. **Profile 维度**：`getLogRoot()` 提供 `getLogRoot(profileId?)`，Profile 独立目录（`<dataRoot>/profiles/<profileId>/logs/`）时日志随之隔离；否则切 Profile 后日志混写、无法归因。默认单 Profile 时等价于 `getLogRoot()`。
7. **保留期 / 容量清理**：`FileLogStore.prune(retentionDays?)` 两条规则并行——
   - 按天：删除 `retentionDays` 前的日期目录；省略时取 `config.retentionDays`（来自 `app.json`），`0` 表示不清理；
   - 按容量：`logs/` 总量超 `logs_limit_mb`（janitor 配置项）时从最旧日期起整目录删。
   由 `dasep-janitor` 的磁盘水位任务调用。
8. **清理必须容忍失败**：Windows 上被外部工具（记事本 tail、grep、编辑器）占用的文件无法删除，会抛 `EBUSY` / `EPERM`。`prune()` 遇到这类错误**跳过该文件继续**，不中断整个水位任务。
9. **崩溃通道必须同步**：`uncaughtException` / `unhandledRejection` 之后进程即将退出，异步写会丢栈。`crash.log` 走 `appendFileSync` + `fsync`，不进异步队列。
10. **启动期日志（boot log）**：`ensureAppDirectories()` 与 `createFileLogger()` 之间、以及配置加载失败时还没有 sink。宿主先装一个**内存 bootstrap sink** 兜住这段，sink 就绪后按序回放并清空。
11. **生命周期**：实现 `dispose()`（flush + close 句柄），由宿主退出流程调用。

---

## 7. 系统内部统一拦截清单

| 拦截项 | 捕获方式 | 落盘 scope | 强制落 crash.log | 备注 |
|---|---|---|---|---|
| 未捕获异常 `uncaughtException` | 进程信号监听 | `sys` | 是 | 兜底：不得让日志系统自身崩溃；同步写 |
| 未处理 Promise rejection | `unhandledRejection` | `sys` | 是 | 同上 |
| `console.*` 输出 | 引导期重定向 | `sys` | 否 | 可关（`captureConsole`）；避免与 DSH 输出重复 |
| DSH 子进程 stdout/stderr | 管道逐行转发 | `dsh` | 否 | 子进程模式；同进程模式则捕获内核 logger 输出 |
| 插件未捕获异常 | cordis `error` 事件订阅 | `dasep.<plugin>` | 否 | 宿主订阅后转发 |

- **拦截器可关**（`captureConsole` 等配置项）。`logging.enabled=false` 会把崩溃通道一并关掉（见 §5.1），这是唯一的总闸。

> **实现注记（`host/errors.ts`）**：宿主由 `startDasep` 在日志装配后挂 `installGlobalErrorHandler`，
> `handleFatalError(sink, logger, err, { onFatal, exit })` 统一收口——`writeCrash(sink, err, 'sys')`（同步 crash.log）
> → 宿主 logger `.error('[sys] 未捕获致命错误：…')` → `onFatal(err)` 回调桌面壳（弹窗 / 输出）→ 默认 `exit(1)`
> （uncaughtException 后进程状态不可靠；壳可在 onFatal 内自行接管恢复）。
> **错误分级**：① 防御校验类 throw（配置非法 / 参数非法 / 未 open 等）不 catch 不降级，逃逸由这里 crash.log 兜底；
> ② 业务可恢复类（SDK 拉取失败、refresh 失败）由调用方 catch 就地记 error、不向上抛；③ 故意 fail-closed（skill-guard）
> 保持抛出、throw 前已记 warn/error；④ 只有核心致命错误（配置损坏拒绝写入、启动核心装配失败等）抛到最上层由这里统一写 + 通知壳。
- `crash.log` 是**单一文件、不进按天目录**，append 写；超过 `maxCrashEntries`（50 条）时从文件头部截断，保留最近若干条。不参与 `maxSegments` 段轮转，也不用 `maxFileSizeMb`——崩溃量按条数比按字节更好判断。

### 7.1 DSH 两种挂载形态

- **插件 patch 进 harness（同进程）**：内核 logger 是 cordis `Logger`，宿主拿到其输出流 → 转发 `dsh` scope（拿不到则退化为只拦子进程模式）。
- **desktop 子进程跑 harness**：接管 stdout/stderr 逐行写，天然隔离、不侵入内核。

### 7.2 前端（WebView）日志桥 —— `dasep/log/write`

前端（`dasep-desktop` React，跑在 Tauri WebView / 浏览器）是**第四个 JS realm**：没有文件系统、
没有 `ctx: DasepContext`（`ctx` 只存在于 Node 进程内的插件作用域）。它的日志**只能经 RPC**
送到 Node 侧落盘：

```
WebView 业务代码                        DSH 进程（node）                    磁盘
┌──────────────────────┐   RPC    ┌─────────────────────────────┐      ┌──────────────┐
│ uiLogger('dasep-ui.x')│ ───────→ │ dasep-tools 桥 /api/dasep/* │ ───→ │ logs/<日期>/  │
│  · console 镜像       │ 批量节流  │  → 控制器 log/write          │      │ app.log      │
│  · 队列(500)+250ms    │          │  → loggerFor(scope)         │      │ scope=       │
│  · pagehide beacon    │          │  → getDefaultLogger         │      │ dasep-ui.*   │
│  · onerror/rejection  │          │  → FileLogStore             │      │              │
└──────────────────────┘          └─────────────────────────────┘      └──────────────┘
```

**四个组成部分**（2026-10-10 接入）：

| 部分 | 位置 | 说明 |
|---|---|---|
| 契约 | `dasep-common/src/types/dsh-tools.types.ts` | `DASEP_TOOLS_METHODS.writeLog` + `DasepLogEntry/Args/Result`；前端常量走 `dasep-common/dsh-tools` 子路径 |
| DSH 进程绑定 | `dasep-desktop/host/dasep-logging.ts`（patch `dasep-logging` 行） | **补齐 DSH 进程的 `initDefaultLogger`**——此前只有 host/dev-all 进程绑过，DSH 里 `getDefaultLogger` 全是 console 兜底。**同步建 store 绑定、异步读 app.json 热更配置**（晚绑定会被先跑的桥缓存住 console 兜底）；**必须排在 `dasep-tools` 之前** |
| 控制器方法 | `dasep-core/src/tools/dasep-tools-controller.ts` | `log/write` 逐条按 `scope` 惰性派生 logger；`op`/`where`/`clientTs` 并入结构化字段；脏数据跳过不炸整批；失败不抛 |
| 前端模块 | `dasep-desktop/src/services/log.ts` | `uiLogger(scope)` / `uiLogError` / `loggedThrowUi` / `errorFields` / `installUiErrorHandlers`（onerror+unhandledrejection）；批量节流（250ms / 每批 ≤100 条）；**pagehide/visibilitychange 用 `navigator.sendBeacon` 兜底**；任何失败只降级 console 并限频告警，绝不影响业务 |

**入口装配**：`src/main.tsx` 在 React 挂载前 `installUiErrorHandlers()` + 记一条 `startup`。

**防递归铁律**：`src/services/rpc.ts` 与 `src/services/log.ts` 内部**禁止**调 uiLogger（logger 自身走 RPC，会成环）；
log.ts 对自身 RPC 失败只 `console.warn` 限频提示。

**等级与字段约定**：
- 每条必带**定位三件套**：`scope`（归属模块）+ `op`（操作）+ `where`（`文件#方法`）；
- 拉取/读取失败 → `warn`；用户操作（增删改配置）失败 → `error`；成功的关键操作 → `info`（不要给每次渲染都加 info）；
- localStorage 读失败是预期回退（隐私模式），记 `debug`；写失败是「配置没存住」的信号，记 `warn`。

**验证**：`.workbuddy/verify-frontend-log-rpc.mjs`（5 组 8 断言：DSH 存活 → token/cookie → 信封 →
落盘行含 op/where → DSH 进程 dasep-logging 绑定）。

### 7.3 函数级追踪助手 —— `dasep-common/src/log/trace.ts`

「函数入口 / 出口 / 关键步骤 / throw 前」的统一落日志工具（纯逻辑、零 IO，logger 为 undefined 时 no-op）：

| 助手 | 等级 | 用途 |
|---|---|---|
| `logEnter(logger, where, fields?)` | debug | 函数入口（`→ 进入 file#fn()`） |
| `logExit(logger, where, startedAt, fields?)` | debug | 函数出口（含耗时 ms） |
| `logStep(logger, where, step, fields?)` | info | 关键步骤 |
| `logCatch(logger, where, error, fields?)` | error | catch 分支（**含 stack**） |
| `loggedThrow(logger, where, msg, {cause, fields})` | error | **throw 之前落日志（含 stack）再抛**，返回 never |
| `traceCall(logger, where, body)` | — | 包裹一次调用：入口/出口/异常自动记录，异常原样重抛 |
| `errText(error)` | — | Error → 一行文本（stack 优先） |

`where` 是 `{ file, cls?, fn }`，由 `whereLabel()` 渲染成 `file#Cls.fn()`——**检索「某个方法都干了什么」
直接按标签过滤**。host 根目录的 `start / bootstrap / init / login / logout / refresh / permissions / loader`
均已按此约定接入。

### 7.4 前端写操作日志覆盖清单（2026-10-10 补齐）

**规则**：每一个「用户可见的写操作」（增 / 删 / 改 / 登记 / 应用）在**成功路径**必须落一条 `info`，
失败路径落 `error`/`warn`；两者都带 `op` + `where`（`文件#方法`）+ `fields`（关键实参）。

**为什么要专门补**：此前这些动作**只在 `catch` 里打日志** → 用户操作成功时 app.log 里一条都没有，
看起来「删除工作空间 / 会话、创建模型 / 删除模型全都没日志」。

| 动作 | 位置（`where`） | 等级 |
|---|---|---|
| 登记工作空间 / 选中已登记项 | `hooks/useWorkspace.ts#createAndSelect` | info |
| 创建项目（mkdir + 登记） | `hooks/useWorkspace.ts#submitCreate` | info |
| 创建文件夹 | `hooks/useWorkspace.ts#createFolder` | info |
| 移除工作空间（真删成功 / 失败） | `components/AiSidebarWorkspaces.tsx#removeWorkspace` | info / error |
| 新建会话（切换工作空间） | `components/AiSidebarWorkspaces.tsx#startSessionIn` | info |
| 置顶 / 取消置顶、重命名、删除会话 | `components/AiSidebarWorkspaces.tsx#togglePin / #renameSession / #removeSession` | info |
| 添加 / 更新模型 | `hooks/useConfiguredModels.ts#saveModel` | info |
| 删除模型 | `hooks/useConfiguredModels.ts#deleteModel` | info |
| 测试连接成功 | `hooks/useConfiguredModels.ts#testModel` | info |
| 应用模型选择（设置页 / 对话页） | `pages/Settings.tsx#applySelection`、`hooks/useModelCatalog.ts#select` | info |
| 自动创建会话（命令/技能目录兜底） | `hooks/useSlashCommands.ts#resolveAgentId` | info |
| 创建 / 更新 / 暂停恢复 / 删除自动化 | `pages/automation/Automation.tsx#save / #toggle / #delete`（scope `dasep-ui.automation`） | info |

已先有日志的（本次未动）：主题切换、默认工作空间、三模型默认选择、当前模型切换、各类读取失败降级。

**验证**：`.workbuddy/verify-ui-action-logs.mjs` —— headless Chrome 驱动真实 UI 走
「自动化 → 创建自动化 → 删除自动化」全链，断言 app.log 里出现对应 `info` 行（含 scope / where / fields），
**13/13**。

---

## 8. 边界：日志 ≠ 遥测 ≠ 审计

| | ILogger（本文） | telemetry_event | audit_log |
|---|---|---|---|
| 形态 | 自由文本运行日志 | 结构化事件（db） | 结构化合规记录（db） |
| 内容 | 排障细节、内部链路 | 会话 / trace 指标 | 谁在何时做了什么 |
| 类别 | **C**（可重建、可清理） | A / C | **不可清** |
| 消费者 | 开发者 / 运维 | 监控面板 | 合规查询 |

- `ILogger` 只做**基础存储**（写文件），不替代 telemetry / audit；它们各自的落库逻辑仍在对应插件。**日志里的 error 不自动喂给 telemetry 的 `alert_error_rate_ratio`**，两者互不驱动。
- **脱敏责任归属**：`ILogger` / `FileLogStore` **不做内容识别**（保持零平台假设、零插件依赖）。落盘前由宿主在写入链路上调用 `dasep-vault.scrub()`。vault 作为**可选服务**：缺失时跳过打码并写一条 debug 提示，**不得静默承诺"已脱敏"**。
- **敏感数据**：默认 `info` 级不落敏感数据；`debug / trace` 属**显式开启**的排查模式，可能含脱敏前内容。
- **类别登记**：`logs/` = **C 类、可清空**，与 `plugin.zh.md` §8.2 一致。

---

## 9. 关键决策与约束（汇总）

| # | 决策 | 约束 |
|---|---|---|
| L-1 | **单一收口** | 所有来源（手动 / 拦截 / DSH）写同一个 `FileLogStore`，多来源用 scope 区分，不分文件（基础版） |
| L-2 | **契约 / 实现分离** | 契约在 `dasep-common`，实现在 `dasep-storage` |
| L-3 | **宿主注入** | 插件只拿注入的 `ILogger`，禁止 new 文件句柄、禁止直连 storage |
| L-4 | **拦截器在宿主** | 系统拦截属宿主引导层，storage 零平台假设 |
| L-5 | **日志可清理** | C 类；保留期 + 容量双规则由 janitor 触发，不阻塞业务 |
| L-6 | **写失败降级** | 日志错误绝不抛给业务主流程；内存兜底必须有界 |
| L-7 | **DSH 只读捕获** | 不解析、不改写内核日志；`dsh` scope 需独立 level 控量 |
| L-8 | **按天 + 按大小双轨轮转** | 防止 trace 级别打爆磁盘；超限切段，不做 `.gz` 压缩 |
| L-9 | **崩溃同步落盘** | `crash.log` 同步写 + fsync，绕过等级与异步队列 |
| L-10 | **脱敏归 vault** | 日志层不做内容识别；`dasep-vault.scrub()` 负责，缺失即跳过不谎报 |
| L-11 | **Profile 隔离** | 多 Profile 各自独立目录，日志随 `getLogRoot(profileId?)` 隔离 |
| L-12 | **指针不用符号链接** | `current.txt` 纯文本，规避 Windows symlink 权限问题 |

---

## 10. 基础版范围

**做**：全局等级 + 按 scope 覆盖、按天目录、单文件大小上限轮转、当日追加写、保留期与容量双规则清理、宿主注入、系统统一拦截（异常 / rejection / console / DSH 输出）、启动期 bootstrap sink、崩溃同步通道、Profile 隔离、C 类可清理。

**明确不做（第一版）**：不按插件分文件、不做 `.gz` 归档压缩（超限轮转后丢弃最旧段）、不上传远程、不做结构化 JSON 落盘（保留纯文本，易读）、不做内容级脱敏（归 vault）、不做配置热更（留口子）。

---

## 附录 · 文档维护规则

1. 改动分层 / 接口，需同步 `dasep-common`、`dasep-storage` 与本文。
2. 新增日志来源，必须先确认其 scope 归属与是否受等级 / 保留期约束，再写入 §2 / §7。
3. 日志与 telemetry / audit 的边界（§8）变更需产品与架构双重确认。
4. 轮转 / 保留 / 水位相关表述必须与 `plugin.zh.md` 中 `dasep-janitor` 的功能清单与配置项一致（`log_retention_days` / `logs_limit_mb`）。
5. 落点目录、数据类别必须与 `plugin.zh.md` §8.2 保持一致。
