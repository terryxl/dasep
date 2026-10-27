# DASEP —— 本地优先的 AI 桌面工作台

**DASEP 是一款通用本地 AI 基座**，面向企业提供高度可扩展的业务模块体系。企业可按需扩展业务模块，实现 **AI 聊天 + 业务审批的上下行通道**；通过**云端连接器**与 **MCP 连接器**接入企业各类业务系统，依托**全域数映**以一个统一入口访问所有系统。聊天窗口已集成 **MCP-UI**，可在窗口内直接完成表单填报与审批，无需进入单个业务系统。

> 本项目为**开源项目**，当前处于早期开发阶段，众多功能仍在持续开发与打磨中，部分能力尚不完善。现阶段**以技术交流与学习为主，暂不建议用于企业级生产环境**，请结合自身情况谨慎评估后使用。

DASEP 是基于 DeepSeek Harness（DSH）内核构建的**本地优先 AI 桌面应用**：对话、资料、业务、内容全部在本地运行。产品能力通过「**能力插件 + 功能模块插件**」两层体系灵活扩展，内置 UI、启动页与斜杠命令均可通过根目录 yml 配置启用或排除。

## 核心功能

### 聊天加强
- **slash 命令**：`/` 唤起办公技能——文档摘要、文档写作、PDF 处理、PPT 生成、表格分析、会议纪要、知识库问答、多语言翻译等，一次对话直达能力。
- **引用增强**：`@` 引用工作区文件、`#` 引用业务表单（发送时自动编码为结构化块）；个人偏好自动注入系统提示词。
- **多会话 / 工作区**：会话按工作区隔离，文件落点四级解析（聊天窗工作目录 → 设置默认工作空间 → 模块声明目录 → 程序安装目录）。

### 审批通道
- 业务审批一体化：发起、待办、处理、列表贯通聊天与审批，落地于 `dasep-business` 模块，无需跳出对话窗口。

### 功能插件（`dasep-plugins/`）
- 能力层插件（cordis）：提供原子能力——AI 能力、资产授权、可观测性等，是模块插件的底层依赖，规范见 `docs/dasep/plugin.zh.md`。

### 模块插件（`dasep-modules/`）
模块插件是前后端一体的产品功能单元。从模块内部抽象出的通用能力：

- **命令动态注入**：slash 命令随模块即插即用（如 `/视频下载` `/视频信息` `/视频摘要`），经 `ctx.dasepCommands` 注册进聊天输入。
- **技能动态注入**：模块自带技能（`SKILL.md`）随模块装配，可被模型按需调用。
- **引用提问注入**：`@` 文件引用、`#` 表单引用编码为结构化块注入提问上下文。
- **交互模式**：命令支持 action（直达执行）/ intercept（放行大模型协同）/ ask（追问）等模式。
- **本地执行**：模块可挂 Node / Python sidecar
- **业务 RPC 通道**：模块独立 channel，前端 ↔ 后端注册调用。

内置模块：**资料库**（文档摄取 / RAG / 资料浏览）、**自动化**（触发 / 定时 / 规则执行）、**工作流编排**（流程画布 / 审批流）、**企业业务**（全域数映 / 业务审批 / 辅助填报 / 交叉风控 / 单据预审 / 流程治理）、**内容素材库**（视频逆向拆解）、**我的授权**（RBAC 展示）。

桌面版封装
个人偏好
跨会话记忆
本地知识库
办公套件加强
推理加强
扩展会话删除
MCP-UI集成
本地沙箱增强（权限可配置、风险加固）
HITL与业务审批能力封装抽象
基础插件扩展
模块插件封装
AI聊天与业务表单打通
聊天历史能力扩展
提示词、技能、连接器审核能力
审计与用量
根据MCP/API动态业务表单渲染



## 架构

| 层 | 目录 | 职责 |
|---|---|---|
| DSH 内核 | `vendor/deepseek-harness` | 上游对话/工具/会话内核（源码不改） |
| 能力插件 | `dasep-plugins/` | cordis 能力插件，提供原子能力 |
| 功能模块插件 | `dasep-modules/` | 前后端一体化产品单元，编排能力插件 |
| 公共库 / 实现 / 存储 | `dasep-common/` · `dasep-core/` · `dasep-storage/` | 契约 / 实现 / 数据存储 |
| dasep 宿主 | `host/` | 装配 ctx 服务与全部插件 |
| 桌面壳 | `dasep-desktop/` | Tauri（Rust）GUI 外壳 + 前端页面 |

## 仓库结构

- `dasep-plugins/`：能力插件（`dasep-plugins/<layer>/<id>/`，`cordis.yml` 声明）
- `dasep-modules/`：功能模块插件（`dasep-modules/<id>/`，`plugin.manifest.yml` 声明，含 frontend/backend）
- `dasep-common/` `dasep-core/` `dasep-storage/`：公共契约 / 实现 / 存储
- `dasep-desktop/`：桌面壳（React 19 + Vite + Tauri v2）
- `host/`：dasep 宿主装配层
- `config/`：运行时配置（`app.json` 等）
- `docs/dasep/`：架构与接入文档
- 根 yml：`dasep.modules.yml`（模块装配 + builtin 排除/默认页）、`dasep.command.yml`（斜杠命令排除）

## 快速开始

前置：Node.js ≥ 20、pnpm；桌面壳另需 Rust + MSVC（详见 docs）。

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

## 文档入口（`docs/dasep/`）

- **module-plugin-spec.zh.md** —— 功能模块插件规范（装配、构建伺服、builtin.excludes / startPage、video-hub 范例）
- **plugin.zh.md** —— 能力插件架构（dasep-plugins）
- **command.zh.md** —— dasep 命令体系（slash 命令）
- **config.zh.md / crypto.zh.md** —— 配置与敏感数据
- **ui-impl.zh.md / tools-api.zh.md / ctx-injections.zh.md / contract-layout.zh.md** —— 前端实现、工具 API、ctx 注入、目录规划
