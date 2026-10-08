# 代码库目录规划（contract-layout）

> **目录规划总纲**：后面新增功能（归档/上传/导出/扫描…）按本规划落目录，不散放、不重复定义。
> 持续维护；与 `tools-api.zh.md`（工具 API 调用面）、`ctx-injections.zh.md`（注入对象）配套。

## 1. 分层总则（新增功能的落位顺序）

| 层 | 位置 | 放什么 | 铁律 |
|---|---|---|---|
| **契约层** | `dasep-common/src/<域>/` | 类型 + 常量 + 纯函数（零 IO） | 不含任何实现；**单一事实源**——方法名/端点/常量只在这里定义一次 |
| **实现层** | `dasep-core/src/<域>/` | 能力实现（IO、编排） | 依赖 common 契约；每个方法 catch 落日志带 stack、不抛 |
| **装配层** | `dasep-desktop/host/`（DSH 插件）/ `dasep-core/src/tools/`（工具 API 控制器） | 把能力挂到通道（webServer 路由 / Tauri IPC） | 薄层，只做适配不分发业务 |
| **适配层** | `dasep-desktop/src/dsh/`（client.ts / rpc.ts / types.ts） | 页面唯一调用面 | 页面只碰这一层，不拼 RPC |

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

## 4. dasep-core 实现层目录规则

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

## 5. 示例：archive（归档）域现状与扩展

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

## 6. 新增功能五步范式（对照 tools-api.zh.md）

1. **契约**：common 对应域加常量 + DTO（方法名进 `DASEP_TOOLS_METHODS`，channel 常量复用）；
2. **实现**：core 对应域写能力（catch 落日志带 stack，不抛）；工具 API 方法在 `dasep-tools-controller.ts` 登记；
3. **装配**：controller 的方法表已由 host 插件动态分发（无需改 host）；
4. **适配**：页面 `createDasepClient`（或 `createDshClient`）加一行，常量从 `dasep-common/dsh-tools` 读；
5. **验证**：`scripts/verify-tools-api.mjs`（信封）+ 对应能力 verify 脚本。
