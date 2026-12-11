# DASEP —— 本地优先的 AI 桌面工作台

**项目主页 · 官网：[dasep.uumachine.com](https://dasep.uumachine.com/)** —— 一页看完产品定位、能力全景、三层架构、部署方式与联系方式。

**DASEP 是一款通用本地 AI 基座**，面向企业提供高度可扩展的业务模块体系。企业可按需扩展业务模块，实现 **AI 聊天 + 业务审批的上下行通道**；通过**云端连接器**与 **MCP 连接器**接入企业各类业务系统，依托**全域数映**以一个统一入口访问所有系统。聊天窗口已集成 **MCP-UI**，可在窗口内直接完成表单填报与审批，无需进入单个业务系统。

> 本项目为**开源项目**，当前处于早期开发阶段，众多功能仍在持续开发与打磨中，部分能力尚不完善。现阶段**以技术交流与学习为主，暂不建议用于企业级生产环境**，请结合自身情况谨慎评估后使用。

DASEP 是基于 DeepSeek Harness（DSH）内核构建的**本地优先 AI 桌面应用**：对话、资料、业务、内容全部在本地运行。产品能力通过「**能力插件 + 功能模块插件**」两层体系灵活扩展，内置 UI、启动页与斜杠命令均可通过根目录 yml 配置启用或排除。

## 核心功能

### 企业业务（`dasep-business`）

把企业已有业务系统接进 DASEP：统一入口查询与填报，**所有写操作先审批、后落地**。

- **业务系统接入**：设置 · 业务系统 → 系统接入，登记系统名称、地址、模块与登录凭据；凭据密文只存 vault，配置仅存引用。系统详情页五个页签（基本信息 / 登录凭据 / 契约 / UI 设置 / 契约源码）。
- **契约生成（`openapi-forge` 技能，`/openapi`）**：只给一个系统地址——有原生 OpenAPI 就直接编译，没有则用宿主侧浏览器录制（真人登录、真实点击）逆向出草稿；随后做清洗、字段标签、必填来源标注、关联字段 `x-refs`、风险分级与覆盖报告，产出可评审的 OpenAPI 3.x 契约。录制只读、凭据只在内存、语料不出工作区；写契约后必须人工确认才导入。
- **契约 → 工具 → MCP 出口**：提交的契约合并为该系统的唯一正式契约，编译成 MCP 工具注册进工具面；同机 `/mcp`（Streamable HTTP + Bearer）对外暴露，读操作直通、写操作一律进审批闸门。
- **全域数映**：左树「业务系统 → 模块 → 表单」，右栏按契约渲染列表 / 详情 / 表单（SchemaForm），支持筛选、排序、分页、导出 CSV，以及勾选数据行「引用提问」带到聊天。目录来自真实表与已提交契约。
- **业务审批（HITL）**：页面按钮、对话内工具、MCP 客户端三个入口共用同一个 `businessDispatchHandler`——授权 → 策略（`config/business-approval.json`）→ 建单挂起；通过后由 `executeLocal` 原路恢复执行，驳回即终止。单据持久化、可跨重启，支持撤回、超时与对账；首页有审批中心卡，设置页有待办。
- **平台表工具**：`dasep_table_list` / `dasep_export_xlsx` / `dasep_table_update` / `dasep_table_delete`，读直连执行，写经审批。
- 规划中：业务审批工作台、业务辅助填报、交叉风控、单据预审、流程治理（当前为占位页）。

### 数字员工（`dasep-employee`）

把「人」配成可调度的持久 Agent：建员工、组团队、派任务、开会，真人全程可介入。

- **员工全生命周期**：五步向导（基本信息 / 技能 / 能力白名单 / 运行参数 / 试聊）。能力和技能都服务端二次校验，白名单只能收窄、不能放宽；员工动作双记 `employeeId` 与发起人。
- **单聊 / 群聊 / 任务板**：单聊即该员工专属会话；团队群聊里 `@` 派单，任务板按 DAG + CAS + owner 管理，支持转派、协办、催办、SLA 回收与死信隔离，任务卡片内嵌在聊天中。
- **会议**：Lead 主持多轮，成员轮流发言，按 `meetingPolicy` 收敛（多数 / 主管定稿 / 轮次上限），产出纪要与行动项；真人可发言、投票、审批、叫停。
- **一句话建团队**：在管家单聊里描述业务并说「帮我建个团队」，生成岗位草案 + 确认卡，点确认后单事务创建员工、绑定技能与能力、建群拉人。不含任何行业预设。
- **长期记忆**：`SELF.md` / `TEAM.md` / 群内员工 md 三作用域，读注入 + 零成本投影 + 自动蒸馏写入，带字符预算，人改内容不被覆盖。
- **常驻职责（Routine）**：定时闹钟 + 业务事件唤醒，带单轮上限、过期补偿窗口与防重入。
- **IM 接入**：扫码绑定 QQ，手机端与员工 / 团队互通，群聊可镜像回发；绑定防劫持。
- **市场**：数字员工市场（模板采纳即建员工）与插件市场（安装 / 启停 / 卸载）。
- **运维**：会话按阈值重建并生成交接说明、停用即禁言（带宽限窗口）、删除级联清理与孤儿目录 GC。

### 聊天加强
- **slash 命令**：`/` 唤起办公技能——文档摘要、文档写作、PDF 处理、PPT 生成、表格分析、会议纪要、知识库问答、多语言翻译等，一次对话直达能力。
- **引用增强**：`@` 引用工作区文件、`#` 引用业务表单（发送时自动编码为结构化块）；个人偏好自动注入系统提示词。
- **多会话 / 工作区**：会话按工作区隔离，文件落点四级解析（聊天窗工作目录 → 设置默认工作空间 → 模块声明目录 → 程序安装目录）。

### 审批通道
- **一条缝、两条轨**：工具执行前统一走 `tools/pre-execute`；回合内同步审批（挂起等回答器），跨回合 / 跨重启走持久化单据 + 重放。
- **入口三处**：对话内审批卡片、首页审批中心、设置页待办；业务动作落地在 `dasep-business`，不跳出聊天窗口。

### 功能插件（`dasep-plugins/`）
- 能力层插件（cordis）：提供原子能力——AI 能力、资产授权、可观测性等，是模块插件的底层依赖，规范见 `docs/dasep/plugin.zh.md`。

### 模块插件（`dasep-modules/`）
模块插件是前后端一体的产品功能单元。从模块内部抽象出的通用能力：

- **命令动态注入**：slash 命令随模块即插即用（如 `/视频下载` `/视频信息` `/视频摘要`），经 `ctx.dasepCommands` 注册进聊天输入。
- **技能动态注入**：模块自带技能（`SKILL.md`）随模块装配，可被模型按需调用。
- **引用提问注入**：`@` 文件引用、`#` 表单引用编码为结构化块注入提问上下文。
- **交互模式**：命令支持 action（直达执行）/ intercept（放行大模型协同）/ ask（追问）等模式。
- **本地执行**：模块可挂 Node / Python sidecar。
- **业务 RPC 通道**：模块独立 channel，前端 ↔ 后端注册调用。

内置模块：**资料库**（文档摄取 / RAG / 资料浏览）、**自动化**（触发 / 定时 / 规则执行）、**工作流编排**（流程画布 / 审批流）、**企业业务**（全域数映 / 契约生成 / 业务审批，其余子业务建设中）、**数字员工**（员工 / 团队 / 任务板 / 会议 / 长期记忆）、**内容素材库**（视频逆向拆解）、**我的授权**（RBAC 展示）。

### 其他能力

**桌面与本地运行**

- **桌面版封装**：Tauri v2（Rust）外壳 + React 19 / Vite 前端，托管 DSH 子进程，提供托盘、快捷键、自动更新。
- **本地知识库**：文档摄取 → 切片 → 向量 / 全文索引 → RAG 检索，由资料库模块承载。
- **本地沙箱增强**：三档权限（只读 / 工作区写入 / 完全访问）由 `config/permission-matrix.json` 配置，保护路径加固、越界提权需确认。
- **办公套件加强**：文档、表格、幻灯片、PDF 的读写与格式转换技能包。

**对话与记忆**

- **个人偏好**：偏好自动注入系统提示词，跨会话生效。
- **跨会话记忆**：主对话与数字员工两侧均支持记忆蒸馏、治理与成本归集。
- **聊天历史能力扩展**：历史检索、批量删除、扩展会话删除、超长会话压缩与摘要。
- **推理加强**：按任务信号自动选择推理强度。

**审批与安全**

- **HITL 与业务审批封装**：审批缝隙、注册式回答器、双轨（同步 / 单据）、审批中心与任务中心。
- **提示词、技能、连接器审核**：资产入库与使用前的审核关卡。
- **审计与用量**：append-only 审计链 + 用量与成本归集。

**扩展与表单**

- **基础插件扩展 / 模块插件封装**：见上两节的两层插件体系。
- **MCP-UI 集成**：聊天窗口内直接渲染 MCP 应用与表单，就地完成填报和确认。
- **AI 聊天与业务表单打通**：`#` 引用表单、勾选数据行「引用提问」、结果回填聊天。
- **按 MCP / API 动态渲染业务表单**：由契约 schema 生成列表、详情与表单，不必为每个系统单写页面。

## 核心模块与目录

### 分层视图

| 层 | 目录 | 职责 |
|---|---|---|
| DSH 内核 | `vendor/deepseek-harness` | 上游对话 / 工具 / 会话内核（源码不改） |
| 契约层 | `dasep-common/` | 类型、常量、纯函数与跨端共享逻辑，零 runtime 依赖 |
| 运行时实现 | `dasep-core/` · `dasep-storage/` | 宿主运行时（WS / 进程 / RPC / 工具面）· 持久化（SQLite / 缓存 / 密钥 / 向量） |
| 文档解析 | `dasep-doc-engine/` | 文档 → 统一 markdown → 结构感知切片 |
| 共享前端 | `dasep-component/` | 壳与模块共用的组件、样式、hooks、SchemaForm |
| 能力插件 | `dasep-plugins/` | cordis 能力插件，提供原子能力 |
| 功能模块插件 | `dasep-modules/` | 前后端一体化产品单元，编排能力插件 |
| dasep 宿主 | `host/` | 装配 ctx 服务与全部插件 |
| 桌面壳 | `dasep-desktop/` | Tauri（Rust）GUI 外壳 + 前端页面 + 壳侧宿主桥 |
| 配置 | `config/` | 运行时配置唯一真源 |

### 目录说明

| 目录 | 包 / 角色 | 内容 |
|---|---|---|
| `dasep-common/` | `@dasep-ai/common` | 契约层：权限判定与审批策略、路径解析、RPC / DTO、会话与长会话、schema、命令、知识 / 向量、沙箱策略、日志与常量。**插件与模块唯一可依赖的公共库**。 |
| `dasep-core/` | `@dasep-ai/core` | 宿主核心实现：WebSocket 生命周期、进程生命周期、RPC 与模块 channel、工具面、模块审批注册表、配置、错误与日志。 |
| `dasep-storage/` | `@dasep-ai/storage` | 持久化实现：`createAppDbAt` 打开 `dasep.db`、文件缓存、配置读写、skill / forge / vault / preference 等存储，向量索引与摄入库。 |
| `dasep-component/` | `@dasep-ai/component` | 前端 UI 资源源码包（TSX + scss，直接消费、不独立发版）：组件、图标、hooks、SchemaForm、DataListView、聊天视图、store、workspaces。 |
| `dasep-doc-engine/` | `@dasep-ai/doc-engine` | 文档解析 Node 实现：统一 markdown 中间态 + 结构感知切片，注册进 `dasep-common` 的解析器注册表，可整体替换为 Python 增强实现。 |
| `dasep-desktop/` | Tauri 桌面壳 | `src/`（React 19 + Vite 页面）、`src-tauri/`（窗口、托盘、快捷键、自动更新、DSH 子进程托管）、`host/`（壳侧宿主桥：审批、偏好、技能包、模块后端装配等）、`dist/`（构建产物）。 |
| `dasep-plugins/` | 能力插件 | 按 8 层职责分目录：`foundation` / `control-security` / `asset-authorization` / `ai-capability` / `execution-collaboration` / `connectors` / `observability` / `persistence`；每个插件含 `cordis.yml` 与 `README.md`，索引见 `dasep-plugins/README.md`。 |
| `dasep-modules/` | 7 个功能模块 | 资料库、自动化、工作流编排、我的授权、企业业务、数字员工、内容素材库（`video-hub`）；每个模块含 `plugin.manifest.yml`、`frontend/`、`backend/`，可选 `skills/`。 |
| `config/` | 配置真源 | `app.json`（横切配置）、`permission-matrix.json`（三档权限矩阵）、`business-approval.json`（业务审批策略与授权收窄）、`tool-intent.json`（工具意图关键词）、`plugins/`（插件参数稀疏覆盖）、`market/`（数字员工市场模板）；dev 直接读，装机拷贝到 `~/.dasep/config/`。 |

### 装配关系

- **依赖方向**：`dasep-modules` → `dasep-plugins` → `dasep-core` / `dasep-storage` → `dasep-common`；`dasep-common` 不依赖任何上层。
- **两个 `host`**：根 `host/` 是 DSH 进程侧宿主装配（bootstrap、登录、加载插件、注入 ctx 服务）；`dasep-desktop/host/` 是壳侧宿主桥，把桌面能力注入 DSH，二者不混用。
- **`config/` 只存差异与默认值**：`app.json` 与权限矩阵入库即全量默认值，插件参数走稀疏覆盖；坏文件整体忽略并回落默认，不阻断启动。

### 仓库其余目录

- `vendor/deepseek-harness/`：DSH 上游内核，不打补丁式修改。
- `host/`：DSH 宿主装配层（`bootstrap.ts` / `loader.ts` / `context.ts` 等）。
- `docs/dasep/`：架构与接入文档（见文末「文档入口」）。
- 根 yml：`dasep.modules.yml`（模块装配 + builtin 排除 / 默认页）、`dasep.command.yml`（斜杠命令排除）、`dasep.patch.yml`（插件加载清单）。
- `dasep-saas/`、`deploy/`、`e2e/`、`scripts/`：SaaS 侧、部署、端到端测试与构建脚本。

## 快速开始

前置：Node.js ≥ 24、pnpm；桌面壳另需 Rust + MSVC（详见 docs）。

```bash
pnpm install          # 唯一安装入口（仓库根，勿在子包单独装）
pnpm dev:all          # 一键启动：dasep 宿主 + DSH 托管进程 + 桌面壳
```

单独跑桌面壳：

```powershell
cd dasep-desktop
pnpm dev              # 开发模式（Vite + Rust 窗口）
pnpm dev:web          # 仅前端预览（无需 Rust），浏览器访问 http://localhost:1420
```

构建：

```bash
pnpm build:plugins    # 编译全部能力插件
pnpm build            # 完整构建：DSH 内核 + 全部插件
```

> 常见坑：改插件需重编译并重启 DSH（网页刷新无效）；Windows patch 路径用绝对路径。
> 桌面壳详细说明见 [`dasep-desktop/README.md`](dasep-desktop/README.md)。

## 文档入口（`docs/`）

> 除 `dasep-api/tech.zh.md` 与 `todo.md` 外，其余均在 `docs/dasep/` 下。

**在线入口**

- **项目主页（官网）** —— <https://dasep.uumachine.com/>：产品定位、核心能力、三层架构、部署与安全边界、联系方式

**总览与架构**

- **dasep.zh.md** —— 产品整体方案与定位（DASEP 全称、能力全景）
- **architecture.zh.md** —— 架构总览与核心能力亮点
- **plugin.zh.md** —— 架构与插件体系权威文档：边界、数据权威、插件划分与「绝不做什么」
- **module-plugin-spec.zh.md** —— 功能模块插件规范：manifest、装配、构建伺服、builtin 排除
- **module-non-nodejs-sidecar.zh.md** —— 模块接 Python 等非 Node 后端的 sidecar 规范
- **industry-plugin-architecture.zh.md** —— 行业能力插件化：动态注入、生命周期、打包预设、TS / Python 双通道
- **contract-layout.zh.md** —— 代码库目录规划总纲
- **ctx-injections.zh.md** —— `ctx.<service>` 注入对象权威清单（对象名 / 类型 / 装配点）
- **super-agent-integration-plan.md** —— dsh-superagent × DASEP 集成方案

**模块与业务**

- **digital-employee.zh.md** —— 数字员工与团队：概念模型、调度、权限、长期记忆、已落地能力清单
- **digital-employee-code-review.zh.md** —— 数字员工用例覆盖评审与代码缺陷 / 优化清单
- **digital-employee-test-case.zh.md** / **digital-employee-test-case-result.zh.md** —— 真人 UI 测试用例集与执行结果
- **employee-runtime-config-params.md** —— 数字员工运行时可配参数盘点与建议落点
- **team-builder-sample-prompts.zh.md** —— 一句话建团队的分行业提示词语料（人工点检用）
- **im-gateway.zh.md** —— IM 通道层设计：微信 / QQ 机器人接入数字员工
- **business-approval.zh.md** —— 业务审批（HITL）机制、四类对象与设计依据
- **business-approval-rollout.zh.md** —— 云端两侧：出站前置与入站后置的实现范围
- **business-approval-layout.zh.md** —— 审核链每块逻辑落在哪个插件 / 包 / 进程
- **business-approval-config.zh.md** —— `config/business-approval.json` 策略配置化与落地状态
- **business-system-design.zh.md** —— 业务系统 / OpenAPI / 连接器三层设计与分层
- **openapi-forge.zh.md** —— 契约接入与 MCP 暴露总体方案（native / 录制两条入口）
- **reflect.zh.md** —— 全域数映：三级树与业务表单渲染
- **schema-form.zh.md** —— 动态表单 / Schema 渲染器设计（列表 / 详情 / 编辑三件套）
- **office-skill-pack.zh.md** —— 9 个基础办公技能包的集成方案

**权限、安全与审批**

- **permission-model.zh.md** —— 三档权限矩阵、沙箱围栏与审批双轴模型
- **unified-permission-rbac.zh.md** —— 组织层级、资源分类、授权与审批合流（RBAC）
- **crypto.zh.md** —— 业务敏感数据的信封加密、密钥生命周期与存储表
- **shell-delete-trash.zh.md** —— Shell 删除改道回收站（含架构重做说明）

**配置、存储与运行时**

- **config.zh.md** —— 配置项归属、权威定义位置与覆盖规则
- **dasep-metadata-storage.zh.md** —— 会话 / 消息元数据（与 DSH 共用 SQLite）
- **dsh-storage-sqlite.zh.md** —— DSH 持久化层切 SQLite + WAL
- **store-vector.zh.md** —— 知识库与向量检索：双库并存、增量扫描、融合检索
- **rag-ingest.zh.md** —— 单机 RAG：目录扫描 → 解析 → 结构切片 → 向量化 → 召回
- **runtime-dependencies.zh.md** —— 非 Node 运行时、二进制、模型、技能资源的统一管理
- **runtime-context.zh.md** —— 运行时上下文段的替换（dasep-prompt）
- **process.env.zh.md** —— 全仓 `process.env.*` 读取点清单
- **path-portability.zh.md** —— 仓库绝对路径占位符化与运行时还原
- **log.zh.md** —— 日志基础存储：等级、按天目录、统一收口
- **error-report.zh.md** —— 错误分级上抛 UI + 全量上云上报
- **websocket.zh.md** —— 与云端的长连接生命周期（建连 / 心跳 / 重连 / 状态机）
- **concurrency-and-tasks.zh.md** —— 多对话、多任务后台并发执行调研与方案
- **long-conversation.zh.md** —— 长会话能力：四维度模型与实现
- **auto-reasoning-effort.zh.md** —— 自动推理档位（默认 Auto，低 / 中 / 高）
- **token-cost-and-tool-profile.zh.md** —— 每轮 token 成本拆解与工具集裁剪口径
- **dsh-capability.zh.md** —— DSH 能力清单与 dasep 可复用面
- **dsh-skill-scanning.zh.md** —— 技能目录扫描治理（自建 dasep preset）

**接口与协议**

- **dasep-api.zh.md** —— 客户端 ↔ SaaS 控制面 HTTP 协议
- **dasep-api/tech.zh.md** —— 后端 API 工程的技术栈与工程约定
- **dsh-rpc-endpoints.md** —— DSH RPC 端点完整清单（`/api/<channel>/<method>`）
- **tools-api.zh.md** —— 壳 UI ↔ 桌面后台调用标准（唯一权威入口）
- **mcp.zh.md** —— MCP 连接器对接方案（协同审批 / 轻量财务 / 进销存）
- **command.zh.md** —— 斜杠命令与 `@` / `#` 触发器的语义、来源与落地状态

**客户端与交互**

- **ui-impl.zh.md** —— 桌面 UI 重写可行性评估（聊天窗口范围）
- **ui.zh.md** —— UI 上抛统一通道（命令拦截结果、审批卡片等）
- **chat-perf-verify.zh.md** —— 聊天性能优化的人工验证清单
- **context-exclusion.zh.md** —— 「移出模型上下文」的请求侧过滤方案
- **dsh-chat-resilience.zh.md** —— DSH 聊天窗口健壮性设计与借鉴
- **dsh-message-rendering-gap.zh.md** —— 消息渲染能力（Markdown / 附件 / 表格 / 图片）差距清单
- **model-output-presentation-gap.zh.md** —— 模型输出过程展示调研与优化策略
- **session-delete.zh.md** —— 会话删除实现方案
- **message-batch-delete.zh.md** —— 消息批量删除（插件 + surface replace）
- **session-list-push-and-thin-endpoint-plan.zh.md** —— `session/list` 收敛方案 v3
- **task-chat-request-audit.zh.md** —— 任务对话点击的请求链路审计

**说明**

- **desktop.zh.md** / **desktop-ui.zh.md** / **dasep-rpc-endpoints.md** / **todo.md** 当前为 0 字节空文件，待补内容。

## 附：DeepSeek Harness（DSH）源码版本与位置

本仓库把上游 agent harness 以**整目录快照**形式 vendored 在 `vendor/deepseek-harness/`，dasep 的宿主装配、插件与桌面壳都基于它二次开发。

### 版本说明

- 上游项目：**DeepSeek Harness**（命令名 `dsh`），由 DeepSeek AI 开源，许可证 **MIT**；官方文档：<https://deepseek-harness.github.io/deepseek-harness/>。
- 当前 vendored 根包：`@deepseek-ai/dsh-root`，版本 **`0.2.2-rc.1`**（以 `vendor/deepseek-harness/package.json` 的 `version` 字段为准）。
- 工具链要求：`pnpm@11.28.5`、Node.js `>=24.9.0`（同样见该 `package.json`）。
- 上游仍处于 **developer preview**，会有破坏性变更（见其 `README.md` / `SAFETY.md`）。
- 注意：vendored 副本**不含 `.git` 目录，也没有 `CHANGELOG` / `VERSION` 文件**，因此无法从目录本身读出对应的上游 commit/tag。需要精确核对上游提交时，以 `package.json` 版本号（或重新拉取对应 tag）为准；升级时建议整体替换该目录并重新构建，不要只覆盖零散文件。

### 源码存放位置与主要目录

根目录：`vendor/deepseek-harness/`（`vendor/README.md` 明确约定：**严禁修改 vendor 下任何代码**）。

| 路径 | 内容 |
| --- | --- |
| `apps/cli/` | `dsh` 命令行入口（`src/bin.ts`） |
| `apps/web/`、`apps/desktop/`、`apps/desktop-host/` | Web UI、桌面端及其宿主进程 |
| `packages/<layer>/<name>/` | 按层拆分的能力包，如 `packages/host/frontend-static`（静态前端托管）、`packages/fs`、`packages/session`、`packages/compaction`、`packages/llm`、`packages/mcp`、`packages/workspace` 等 |
| `native/system/` | 原生 addon（`build:native-system`） |
| `python/sdk/`、`python/sdk-runtime/` | Python 侧 SDK 与运行时 |
| `docs/`、`website/`、`scripts/`、`patches/`、`vendor/` | 上游文档、站点、构建脚本、补丁与自带第三方依赖 |

### 构建与运行接线

- 构建 DSH 内核：根 `package.json` 的 `pnpm build:dsh`（等价于 `cd vendor/deepseek-harness && pnpm run build`）；完整构建 `pnpm build` = `build:dsh` + `build:dasep`。
- 运行时数据目录：`DSH_HOME` 默认 `%USERPROFILE%\.dasep\dsh`（会话、SQLite、profile、patch 等）。
- 桌面壳装配脚本（`dasep-desktop/package.json`）：
  - `pnpm dsh:setup`：初始化 `dasep` profile 与版本豁免；
  - `pnpm dsh:host`：先打 pi-ai 回放/effort 补丁、构建 Web 前端、生成 overlay，再以 `--profile dasep --patch .../dasep-frontend.patch.yml` 启动 DSH。
- 本地 dev-all 启动的 DSH webserver 首选端口为 **18818**（上游默认 19387）；实际访问地址与 token 记录在 `%USERPROFILE%\.dasep\dsh\last-url.txt`，桌面 Vite（`http://localhost:1420`）通过 `/api` 代理转发到该端口。

### 不改 vendor 的扩展方式

dasep 对 DSH 的定制一律走「宿主插件 + 补丁/overlay + 配置」，而不是直接改 `vendor/deepseek-harness`：

- DSH 进程侧宿主装配与插件：根 `host/`（`bootstrap.ts` / `loader.ts` / `context.ts` 等），经 `DASEP_HOST_PLUGINS` 等环境变量挂载。
- 桌面壳侧宿主桥：`dasep-desktop/host/`（如 `dasep-frontend.ts`、`dasep-approval.ts`、`dasep-session-delete.ts`），通过 `globalThis` 等公共通道与 DSH 补丁协作。
- 前端覆盖：`scripts/make-overlay.mjs` 生成 overlay，配合 `dasep-desktop` 的 `dasep-frontend.patch.yml` 注入；DSH 包依赖闭包清单见 `config/dsh-web-pkgs.json`。
- 只读调研：`docs/dasep/` 下多篇文档（如 `ui-impl.zh.md`、`auto-reasoning-effort.zh.md`、`dsh-capability.zh.md`）记录了对 vendor 源码的逐条核对结论，可作为定位实现的索引。

> 升级 DSH 版本后，需重新执行 `pnpm build:dsh` 与 `dasep-desktop` 的 `dsh:setup` / `dsh:host`，并回归上述 patch、overlay 与 `config/dsh-web-pkgs.json` 依赖闭包是否仍兼容。
