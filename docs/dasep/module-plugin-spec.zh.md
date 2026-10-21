# DASEP 功能模块插件规范与目录定义

> 定位：在既有**能力插件**体系（`dasep-plugins/<layer>/<id>/`，见 `plugin.zh.md`）之上，定义**功能模块插件**——即「前端页面 + 后端能力」前后端一体化的产品功能单元（资料库 / 自动化 / 工作流编排 / 我的授权 / 企业业务）。
> 关系：功能模块插件是**上层编排单元**，它引用若干底层能力插件（cordis），并携带自身前端页面 bundle；两者经同一 manifest + 生命周期联动装配。
> 本文档只定义**规范与目录**（契约先行），不动业务代码；与 `industry-plugin-architecture.zh.md`（行业插件化方案）配合使用。

---

## 1. 两层插件模型

| 维度 | 能力插件（既有，36 个） | 功能模块插件（新增，5 个） |
|---|---|---|
| 代码形态 | 纯后端 cordis 插件（`index.ts` 装配入口 + `apply`） | 前端 bundle + 后端能力引用，前后端一体化 |
| 目录 | `dasep-plugins/<layer>/<id>/` | `dasep-modules/<id>/` |
| 清单 | `cordis.yml`（能力声明） | `plugin.manifest.yml`（前后端一体化声明） |
| 职责 | 提供一项原子能力（决策/数据/能力唯一 owner，§2.4） | 组装一个**用户可见功能**（页面 + 能力编排） |
| 生命周期 | 服务可用性驱动（§3.2） | 前后端联动（§8） |
| 打包 | `dasep.patch.yml` 静态清单 | 行业 pack `plugins.ref` 引用（可构建期裁剪） |

> **不变量**：功能模块插件**不得**实现任何原子业务决策（授权/审核/护栏/额度/记忆各有唯一 owner，A-4）。它只**编排**能力插件与页面，规则仍归能力插件。违反即架构错误。

---

## 2. 功能模块插件目录结构

新增顶层目录 `dasep-modules/`，与 `dasep-plugins/`（能力插件）、`dasep-desktop/`（外壳）并列。

```
dasep-modules/                          ★ 功能模块插件根（前后端一体化）
├─ dasep-knowledge/                    资料库
│   ├─ plugin.manifest.yml            前后端一体化清单（见 §4）
│   ├─ README.md                      职责 / 子能力 / 前端页面 / 依赖 / 不做 / 打包预设
│   ├─ frontend/                      前端 bundle（builtin，随主应用构建期编译，不进 pack）
│   │   ├─ index.ts                   defineBundle({ id: "dasep.knowledge", ... })
│   │   ├─ workspaces/                页面组件（检索 / 浏览 / 上传）
│   │   └─ views/                     导航 / 菜单项
│   └─ backend/                       装配入口：声明引用哪些能力插件（plugins.ref）
│       └─ index.ts
├─ dasep-automation/                  自动化（自动化执行）
│   ├─ plugin.manifest.yml
│   ├─ README.md
│   ├─ frontend/  (index.ts / workspaces / views)
│   └─ backend/  (index.ts)
├─ dasep-workflow/                    工作流编排（流程定义 / 编排）
│   ├─ plugin.manifest.yml
│   ├─ README.md
│   ├─ frontend/  (index.ts / workspaces / views)
│   └─ backend/  (index.ts)
├─ dasep-authority/                   我的授权（仅展示页）
│   ├─ plugin.manifest.yml
│   ├─ README.md
│   ├─ frontend/  (index.ts / workspaces / views)
│   └─ backend/  (index.ts)
├─ dasep-business/                    企业业务（6 子能力一个插件）
│   ├─ plugin.manifest.yml
│   ├─ README.md
│   ├─ frontend/
│   │   ├─ index.ts
│   │   ├─ workspaces/
│   │   │   ├─ overview/              全域数映
│   │   │   ├─ approval/              业务审批
│   │   │   ├─ form-assist/           业务辅助填报
│   │   │   ├─ risk-control/          交叉风控
│   │   │   ├─ pre-audit/             单据预审
│   │   │   └─ process/               流程治理
│   │   └─ views/
│   └─ backend/
│       └─ index.ts
└─ README.md                          功能模块插件总览与索引
```

**命名规范**（对齐 plugin.zh.md §3.1）：目录纯英文 kebab-case，`dasep-<domain>`；前端 bundle id 用 `dasep.<moduleId>`（域名式）；事件前缀 `dasep/modules/<moduleId>/<动作>`。**例外**：非核心独立模块（外围能力，如 `video-hub`）允许不带 dasep 前缀，bundle id 相应为 `<ns>.<moduleId>`（如 `video.hub`），事件前缀 `<ns>/modules/<moduleId>/<动作>`。

**与既有页面目录的关系（迁移方向）**：

| 现有 `dasep-desktop/src/pages/` | 归属功能模块插件 |
|---|---|
| `reflect/` | `dasep-business`（全域数映） |
| `automation/` | `dasep-automation` + `dasep-workflow` |
| `library/` | `dasep-knowledge` |
| `ApprovalCenter.tsx`（components） | `dasep-business`（业务审批） |
| `manage / market / setting / schema-preview` | 平台内核 / 待定（不在 5 模块内，留内核） |

> 迁移规则：页面组件**移入**对应模块的 `frontend/workspaces/`，`dasep-desktop` 只保留壳（`createApp` + 平台内核 bundle + 装配清单）。

---

## 3. 后端能力插件引用（plugins.ref）

功能模块插件**不重新实现能力**，通过 `backend/` 声明引用底层能力插件（`dasep-plugins/` 内）。引用即「组装关系」，运行时由后端 ModuleRegistry 统一装配。

| 功能模块 | 引用的能力插件（既有） | 说明 |
|---|---|---|
| `dasep-knowledge` | `dasep-knowledge-ingest`、`dasep-rag-bridge`、`dasep-store-vector`、`dasep-doc-pipeline` | 资料库 = 摄取 + 检索 + 向量 + 解析 |
| `dasep-automation` | `dasep-workflow`（执行）、`dasep-session`、`dasep-notify` | 自动化执行层 |
| `dasep-workflow` | `dasep-session`、`dasep-connector-core` | 编排 / 流程定义（画布） |
| `dasep-authority` | `dasep-rbac` | 授权展示页；裁决仍在内核 |
| `dasep-business` | `dasep-connector-core`、`dasep-session`、`dasep-approval`、`dasep-channel` | 6 子能力编排 |

---

## 4. plugin.manifest.yml 规范

前后端一体化清单。字段对齐 `plugin.zh.md` 的 id / name / description / config，新增 `frontend` 与 `presets`。

```yaml
id: dasep-business                  # 纯英文 kebab-case
name: 企业业务
version: 0.1.0
kind: module                        # 功能模块插件（区别于能力插件 kind:plugin）
description: 全域数映 / 业务审批 / 业务辅助填报 / 交叉风控 / 单据预审 / 流程治理
requires:                           # 后端能力插件依赖（来自 dasep-plugins）
  - dasep-connector-core
  - dasep-session
  - dasep-approval
backend:                            # 装配入口：引用能力插件（可省略 entry，纯引用）
  entry: backend/index.ts
  refs:
    - dasep-overview                # 全域数映后端（若有独立后端能力）
    - dasep-approval                # 复用 L4 审核中心
frontend:                           # 前端 bundle（builtin，同仓，不进 pack）
  bundle: frontend/index.ts         # defineBundle 入口
  component:
    kind: builtin                   # ★ builtin：同仓静态编译 + 注册表装配激活
  workspaces:
    - { id: biz.overview,     caption: 全域数映,     module: business }
    - { id: biz.approval,     caption: 业务审批,     module: business }
    - { id: biz.form-assist,  caption: 业务辅助填报, module: business }
    - { id: biz.risk-control, caption: 交叉风控,     module: business }
    - { id: biz.pre-audit,    caption: 单据预审,     module: business }
    - { id: biz.process,      caption: 流程治理,     module: business }
  views:
    - { id: biz.menu, title: 企业业务, position: left }
presets:
  default: true                       # 行业默认开；pack 可覆盖
  submodules:                         # 模块内子能力可单独启停
    risk-control: { default: true }
    pre-audit:      { default: true }
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 模块唯一 id（`dasep-<domain>`） |
| `kind` | `module` | 功能模块类型 |
| `requires` | string[] | 后端能力插件依赖（在 `dasep-plugins` 注册表内，装配顺序 = 依赖优先级） |
| `backend.entry` | path | 装配入口（可选；纯引用可省略） |
| `backend.refs` | string[] | 显式引用的能力插件集合 |
| `frontend.bundle` | path | `defineBundle` 入口 |
| `frontend.component.kind` | `builtin` | 内置同仓 bundle；三方远程用 `remote` |
| `frontend.workspaces` | list | 注册的工作区（页面） |
| `frontend.views` | list | 导航 / 菜单贡献 |
| `presets` | map | 行业默认开关；`submodules` 支持模块内再裁剪 |

---

## 5. 行业包 pack.yml 规范（含 plugins.ref）

行业包通过 `plugins.ref` 引用功能模块插件 / 能力插件（官方信任链，跳过下载/签名/扫描），通过 `presets` 决定开不开，不用的行业**构建期裁剪**。

```yaml
schema: 1
id: dasep-pack-manufacturing
kind: industry
name: 制造业行业包
version: 1.0.0
plugins:
  ref:                        # ★ 引用内置功能模块/能力插件（官方信任链）
    - dasep-business          # 企业业务（制造业默认开）
    - dasep-knowledge         # 资料库
    - dasep-workflow          # 工作流编排
    - dasep-authority         # 我的授权
  ts:                         # 三方随包 TS 插件（代码进 pack）
    - commerce-order-worker
  python:                     # 三方随包 Python 插件（sidecar）
    - commerce-forecast
ui:
  pages: module-plugins        # 页面装配清单（由 dasep-engine 消费）
assets:                        # 资产预设（提示词/技能/连接器/资料库资产，走 asset-hub）
  - { id: intro-prompt,  type: prompt }
  - { id: order-skill,   type: skill }
grant:
  - { asset: intro-prompt,  action: read,  subject: '*' }
presets:
  manufacturing:
    dasep-risk-control: true
    dasep-pre-audit: true
  ecommerce:
    dasep-risk-control: false       # 电商关闭交叉风控（构建期即不打包）
    dasep-pre-audit: false
```

---

## 6. 后端 ModuleRegistry 接口契约（dasep-common 落点）

落点：`dasep-common/src/module/module-registry.types.ts`（类型契约，无副作用，对齐 dasep-common 定位）。

```ts
// dasep-common/src/module/module-registry.types.ts
export type ModuleStatus = 'installed' | 'enabled' | 'disabled' | 'errored';

export interface ModuleState {
  id: string;
  version: string;
  status: ModuleStatus;
  requires: string[];          // 能力插件依赖
  refs: string[];              // 引用的能力插件
  frontendBundle?: string;     // bundle id
  enabledAt?: number;
}

export interface ModuleRegistry {
  list(): ModuleState[];
  status(id: string): ModuleState;
  install(id: string): Promise<void>;   // 三段事务（准备→提交→回滚，见 §14 方案）
  enable(id: string): Promise<void>;    // 后端装配能力 + 广播 → 前端激活页面
  disable(id: string): Promise<void>;   // 后端 disposer + 广播 → 前端卸载页面
  uninstall(id: string): Promise<void>;
  on(event: 'enabled' | 'disabled' | 'errored', handler: (id: string) => void): void;
}
```

---

## 7. 前端 Bundle 契约（对标 nsf，dasep-common / dasep-engine 落点）

落点：`dasep-common/src/ui/bundle.types.ts` + `dasep-desktop/src/engine/bootstrap.tsx`。

```ts
// dasep-common/src/ui/bundle.types.ts —— 只放类型，不含实现
export interface Bundle {
  id: string;                 // "dasep.business"
  version: string;
  requires?: string[];        // 依赖 bundle（被依赖者先装配）
  activate?(ctx: BundleContext): void;
}

export interface Workspace { id: string; caption: string; module: string; }
export interface View     { id: string; title: string; position: 'left' | 'top' | 'right'; }
export interface Command  { id: string; title: string; run: () => void; }

export interface BundleContext {
  registerWorkspace(w: Workspace): void;
  registerView(v: View): void;
  registerCommand(c: Command): void;
  on(event: string, handler: (...a: unknown[]) => void): void;
}

export declare function defineBundle(b: Bundle): Bundle;
```

```ts
// dasep-desktop/src/engine/bootstrap.tsx —— 装配（壳只写清单，不载业务）
export function createApp(bundles: Bundle[]) {
  // 校验：重复 id / requires 顺序（nsf bootstrap 两条）
  // 装配顺序 = 依赖优先级，行业定制最后
  // 失败 → 装配失败页（而非白屏）
}
```

---

## 8. 生命周期联动（enable / disable）

| 动作 | 后端（ModuleRegistry） | 前端（bundle 注册表） |
|---|---|---|
| `enable(id)` | `ctx.plugin(能力插件)` 装配 + 写 `plugin_registry` + 广播 `enabled` | `import()` 该模块 bundle + `activate(ctx)` 注册 workspaces/views |
| `disable(id)` | `disposer()` 卸载 + 广播 `disabled` | 从注册表移除导航、卸载已加载 chunk |
| 加载时序 | 首屏先渲染平台内核骨架 | 后端就绪后推送已启用模块清单 → 前端按依赖序装配 |

> 前端是后端状态**只读投影 + 操作入口**；注册经 `BundleContext`、装配经 `createApp` 清单，两端配置同源于 manifest `id/version/requires`（防漂移）。

---

## 9. 模块目录落点总表

| 模块 id | 前端 bundle id | 前端页面 | 引用能力插件 | 打包预设 |
|---|---|---|---|---|
| `dasep-knowledge` | `dasep.knowledge` | 资料库（检索/浏览/上传） | knowledge-ingest, rag-bridge, store-vector, doc-pipeline | 制造/办公开，电商/门店可关 |
| `dasep-automation` | `dasep.automation` | 自动化（执行/触发/日志） | workflow, session, notify | 各行业默认开 |
| `dasep-workflow` | `dasep.workflow` | 工作流编排（画布/流程定义） | session, connector-core | 各行业默认开 |
| `dasep-authority` | `dasep.authority` | 我的授权（展示页） | rbac（裁决在内核） | 默认开 |
| `dasep-business` | `dasep.business` | 全域数映/审批/填报/风控/预审/流程治理 | connector-core, session, approval, channel | 制造业开；模块内 6 子能力可再裁 |
| `video-hub`（非核心独立） | `video.hub` | 素材库/采集任务（爆款视频逆向拆解，源自 hot-prompt） | Python sidecar（采集链） | 默认关，按需启用 |

---

## 10. 验收不变量

1. 一个行业 pack 的 `plugins.ref` + presets 决定 6 个模块要不要；不需要的模块**构建期裁剪**（前端 bundle 与后端引用都不进安装包）。
2. 启用模块 → 前端出现对应页面 + 后端能力可用；关闭 → 都不存在（不渲染而非渲染后报错）。
3. 模块内无任何原子业务决策（A-4 唯一 owner 不破坏）。
4. `dasep-authority` 卸载只摘授权页，**不摘** rbac 权限模型（裁决在内核）。
5. 依赖无环（A-5）；任意模块禁用系统仍能启动（A-6）。
6. 现有 36 能力插件 + desktop 功能在模块化后**不回归**（作为 Step 2 验收基线）。
