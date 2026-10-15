# 代码库目录规划（contract-layout）

> **目录规划总纲**：后面新增功能（归档/上传/导出/扫描…）按本规划落目录，不散放、不重复定义。
> 持续维护；与 `tools-api.zh.md`（工具 API 调用面）、`ctx-injections.zh.md`（注入对象）配套。

## 1. 分层总则（新增功能的落位顺序）

| 层 | 位置 | 放什么 | 铁律 |
|---|---|---|---|
| **契约层** | `dasep-common/src/<域>/` | 类型 + 常量 + 纯函数（零 IO） | 不含任何实现；**单一事实源**——方法名/端点/常量只在这里定义一次 |
| **实现层** | `dasep-core/src/<域>/` | 能力实现（IO、编排） | 依赖 common 契约；每个方法 catch 落日志带 stack、不抛 |
| **装配层** | `dasep-desktop/host/`（DSH 插件）/ `dasep-core/src/tools/`（工具 API 控制器） | 把能力挂到通道（webServer 路由 / Tauri IPC） | 薄层，只做适配不分发业务 |
| **适配层** | `dasep-desktop/src/services/`（client.ts / rpc.ts / types.ts / stream.ts / log.ts / modelProfile.ts / fileUpload.ts / forkSession.ts / desktop-behaviors.ts） | 页面唯一调用面 | 页面只碰这一层，不拼 RPC |

## 2. dasep-common 契约层目录规则

```
dasep-common/src/
├── <能力域>/                  # 通用能力域目录（有实现层的通用能力）
│   ├── <域>.types.ts          #   ← 通用契约放这里（可被多业务复用）
│   ├── <业务>.types.ts        #   ← 每个业务场景 DTO 独立文件（如 upload-day-logs.types.ts）
│   ├── <纯函数>.ts            #   ← 无 IO 的纯函数（如 cron.ts、date-input.ts）
│   └── index.ts               #   统一再导出
├── types/                     # 跨能力契约集中区（被多域引用的：context/model/telemetry/dsh-tools…）
├── constants/                 # 全局常量（API 路径等）
├── dtos/  paths/  utils/  http/  session/  …  # 基础工具/常量
```

**放置规则**：
- **通用契约**（可复用）：放能力域根文件 `<域>.types.ts`，继续往这里加；
- **业务场景 DTO**：同目录独立文件 `<域>/<业务>.types.ts`，由 index.ts 再导出（导出路径不变，消费方无感）；
- **跨域契约**：`types/` 下（如 `dsh-tools.types.ts` 是工具 API 通道契约，含 channel/method 常量）。

## 3. 浏览器侧 import 规则（防拖 node 链）

页面（Vite 前端）import common **运行时值**会经顶层 index 把整个 common 链拖进 bundle
（`paths/` 用 node:os/path/fs、`http/` 用 node:crypto → Vite 构建失败）。

- **运行时值（常量）**：走 **exports 子路径**，只 import 目标文件：
  ```ts
  import { DASEP_TOOLS_CHANNEL, DASEP_TOOLS_METHODS } from 'dasep-common/dsh-tools'
  ```
  子路径在 `dasep-common/package.json` 的 `exports` 里登记（`./dsh-tools` → `dist/types/dsh-tools.types.*`）；
- **类型**：`import type { ... } from 'dasep-common'`（编译期擦除，不产生 runtime，顶层即可）；
- **新增可被浏览器引用的纯常量域** → 同步在 common `exports` 加子路径。

## 4. dasep-desktop/src 目录规划（浏览器侧分层）

```
dasep-desktop/src/
├── pages/                     # 路由页（App.tsx 里按 hash 分发）
│   ├── Chat.tsx / Home.tsx / Layout.tsx / Settings.tsx   # 顶层页
│   └── <功能域>/              # 与 components/<功能域>/ 一一对应
├── components/                # 业务 UI 组件
│   ├── <顶层组件>.tsx         # Sidebar / Topbar / Toaster / TaskCenterPanel …
│   └── <功能域>/              # automation / chat / data-view / library / manage / market / reflect / setting / workspace
├── schema-form/               # 声明式渲染层（独立成层，见下方第 2 条）
├── store/                     # 全局状态（*Store 模块；只存状态与订阅，不做 IO）
├── services/                  # 后端 / 本壳适配层 = §1 的「适配层」
├── hooks/                     # 可复用 React 逻辑（不含 DOM 结构）
├── lib/                       # 浏览器 / 桌面壳原生能力封装（剪贴板取文件、原生文件与文件夹选择）
├── styles/                    # 全局样式与 *.module.scss
├── types/                     # 跨模块前端类型
└── assets/                    # 静态资源
```

**落位规则**（新增东西时对照）：

| 要加的东西 | 放哪 | 铁律 |
|---|---|---|
| 新页面 | `pages/<功能域>/` | 同时在 `components/<功能域>/` 放它的组件；路由在 `App.tsx` 注册 |
| 页面内组件 | `components/<功能域>/` | 功能域目录名与 `pages/` 对齐，别另起名字 |
| 全局状态 | `store/` | 只存状态与订阅；与后端通信一律走 `services/` |
| 后端 / 本壳调用 | `services/` | **页面只碰这一层，不拼 RPC**（承接 §1 适配层铁律） |
| 可复用 React 逻辑 | `hooks/` | 不含 DOM 结构 |
| 浏览器 / 桌面壳原生能力 | `lib/` | 纯函数或薄封装，不持有业务状态 |
| 声明式渲染 | `schema-form/` | 独立成层，勿并入 `pages/`、`components/` 或 `lib/` |

**两条容易踩的线**：

1. **`schema-form/` 必须保持独立成层**。它是被多层消费的**渲染引擎**（19 文件，自带 barrel `index.ts`、契约 `types.ts`、注册表 `cells.tsx` / `widgets/`；且**不引 `dasep-common` 根 barrel**，只走 `dasep-common/schema` 子路径以保证零依赖 / 零 IO / 零 DOM）。消费方横跨两层：`pages/schema-preview/SchemaPreview.tsx` 与 `components/data-view/*`、`components/reflect/ReflectFormView.tsx`。
   - 进 `pages/` → `components/` 要 import 它 ⇒ 凭空造出 `components → pages` 的**反向依赖**；
   - 进 `components/` → 与它的消费者 `components/data-view/`（列表编排层）同级，**上下游层次消失**；
   - 进 `lib/` → 污染「原生能力封装」的语义。
2. **`dasep-desktop/data/`（仓库根下）不是 `src/` 的一部分**。它是静态 / 演示数据（`home.ts`、`library.ts`、`reflect.ts`、`reflect-forms/`、`permission-test-*`）。组件里出现 `"../../data/home"` 指的是**它**，不要与前端代码目录混为一谈。

**历史沿革（2026-10-15 目录重构）**：

| 旧 | 新 | 备注 |
|---|---|---|
| `src/data/` | `src/store/` | 15 个 `*Store` 模块，文件名不变 |
| `src/dsh/` | `src/services/` | 8 个适配模块，文件名不变 |
| `src/desktop/index.ts` | `src/services/desktop-behaviors.ts` | 窗口级行为，同时改名 |
| `src/pages/schema-form/` | `src/pages/schema-preview/` | 消除与渲染层 `src/schema-form/` 的同名 |

> 做同类重构时注意：`src/` 与仓库根的 `data/` 存在**同名不同物**的目录，相对路径替换**不能按层级推算**，只能按文件名锚定。

## 5. dasep-core 实现层目录规则

```
dasep-core/src/
├── <能力域>/                  # 通用能力实现（与 common 域同名）
│   ├── tools.ts               #   工具探测（如压缩工具探测）
│   ├── compress.ts / decompress.ts
│   └── …
├── <业务模块>/                 # 业务编排（复用通用域）：logs/（日志上传）、config/、error/、tools/…
└── index.ts                   # 顶层再导出能力
```

**规则**：通用能力实现（压缩/解压/探测）→ `core/<域>/`；业务编排（把通用能力串成业务动作）→ 业务模块目录。

## 6. 示例：archive（归档）域现状与扩展

```
dasep-common/src/archive/
├── archive.types.ts            # 通用原语：ArchiveToolKind/Info、Compress/Decompress 契约（可复用）
├── upload-day-logs.types.ts    # 业务 DTO：日志按日压缩上传（UploadDayLogsOptions/Result）
└── index.ts                    # 两个都再导出

dasep-core/src/archive/         # 通用实现：tools.ts（工具探测）、compress.ts、decompress.ts
dasep-core/src/logs/upload.ts   # 业务编排：uploadDayLogsToSaaS（压缩→上传）
```

**后面新增**（举例）：
- 会话导出 zip → `common/archive/session-export.types.ts` + `core/session/export.ts`
- 附件打包下载 → `common/archive/attachment-bundle.types.ts` + `core/archive/` 复用 + 业务编排
- 通用契约（新工具种类、新压缩参数）→ 直接加 `archive.types.ts`

## 7. 新增功能五步范式（对照 tools-api.zh.md）

1. **契约**：common 对应域加常量 + DTO（方法名进 `DASEP_TOOLS_METHODS`，channel 常量复用）；
2. **实现**：core 对应域写能力（catch 落日志带 stack，不抛）；工具 API 方法在 `dasep-tools-controller.ts` 登记；
3. **装配**：controller 的方法表已由 host 插件动态分发（无需改 host）；
4. **适配**：页面 `createDasepClient`（或 `createDshClient`）加一行，常量从 `dasep-common/dsh-tools` 读；
5. **验证**：`scripts/verify-tools-api.mjs`（信封）+ 对应能力 verify 脚本。
