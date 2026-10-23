# DASEP 模块「非 nodejs 代码」接入规范（python 等 sidecar）

> 定位：在 `module-plugin-spec.zh.md` 定义的功能模块插件体系之上，补齐**非 nodejs 后端运行时**
> 的接入约定——让 python（及将来的其他非 nodejs 语言）能力以 **sidecar** 形态接入 dasep：
> 声明 → 启动 → 通讯 → 模型通道，全部**平台通用化**，模块只自持能力，平台只做生命周期与转发。
> 本文档只定规范（契约先行），落地实现另列（§8）。与 `business-approval-layout.zh.md` /
> `unified-permission-rbac.zh.md`（业务审批/授权轴）配合，**本地沙箱轴完全独立，不在本文档范围**。

---

## 1. 背景与现状（为什么要这份规范）

**现状缺口（探查证实）**：
- 功能模块 backend 目前**只支持 nodejs**：`dasep-module-backend`（`dasep-desktop/host/`）读
  `dasep.modules.yml` 启用清单 → 读 `plugin.manifest.yml` 的 `backend` 块（`dist` + `entryFile` +
  `runtime`）→ 仅当 `runtime === 'nodejs'` 时 import 编译产物并 `apply(ctx)`，否则**只记日志跳过**，
  「交由对应 sidecar 装配器处理」——但那个装配器**不存在**。
- `module-plugin-spec.zh.md` 已把 `video-hub` 定位为「Python sidecar（采集链），默认关，按需启用」，
  行业 pack 里也有 `plugins.python` 占位，但**具体接入契约未细化**。
- 待接入能力已有实现：`hot-prompt/auto/src/helper`（多平台视频提取 / OCR / 录音 / 转写，
  `extract_media()` 统一入口返回 JSON，独立 venv + Playwright/OpenCV/PaddleOCR）。

**规范要打通的四件事**：① 声明（manifest 怎么描述非 nodejs）② 生命周期（平台怎么启动/停 python 进程）
③ 进程通讯（python 与 DSH/前端怎么交互）④ 模型通道（python 能力怎么进聊天窗口大模型，走什么审批）。

---

## 2. 总体架构

```
[前端]
   module-loader + vite 注入 frontend.dist/bundle（与 nodejs 模块**同一条**，不含差异）

[DSH 进程]
   dasep-module-backend（nodejs）  ── 现有，不动
   dasep-module-sidecar-backend（非 nodejs，新增装配器）
      │  读同一 dasep.modules.yml，按 manifest runtime 分支
      │  ① 按需 spawn python 子进程（每任务一次）或 ② 常驻 http sidecar（协议见 §5）
      ▼
[非 nodejs sidecar 进程]
   main.py → 读 stdin(NDJSON 信封) / 收 http 请求 → dispatch(method,args) → 写 stdout / 回包 → 退出
      │
      ▼
[模型通道]
   模块工具经 module-approval 注册（toolIds + dispatch）→ 聊天窗口调 `video-hub.extract` →
   Host 通用代理 dispatchForTool 定位模块 → sidecar 装配器 spawn python 执行 → 返回 JSON → 模型消费
   需审批的工具走模块审核通道（dispatch 建单 → 裁决 → publishResult 下行 → Host 回调）
```

- **前端注入无差异**：非 nodejs 模块的 `frontend` 块与 nodejs 完全一致（bundle/dist/workspaces/views）。
  差异只在 `backend` 块。
- **本地沙箱轴不参与**：python 能力属于「业务/内容」轴，与 `sandbox-policy` / `permission-matrix` /
  `tool-intent-guard` 完全独立（同 dasep-business）。操作本地系统/网络的行为仍由本地沙箱管，不在本规范。

---

## 3. 声明规范（plugin.manifest.yml backend 块）

### 3.1 统一形态（与 nodejs 并列，`runtime` 区分）

沿用现有解析（`readBackendEntry` 读 `dist/entryFile/runtime`），非 nodejs 用同一 `runtime` 字段声明，
装配器按 runtime 分支；为 sidecar 补充专属字段。**不引入旧的 `kind: python` 冲突形态**。

```yaml
id: video-hub
name: 内容素材库
version: 0.1.0
kind: module
backend:
  runtime: python            # ★ 非 nodejs 运行时标识（nodejs | python | …）
  entry: backend/main.py     # 源码入口（sidecar 进程入口；不再要求编译产物）
  dist: backend              # 运行目录（含源码/依赖/venv；装配器以此为 cwd）
  entryFile: main.py         # 入口文件名（= entry 的 basename，与 nodejs 对称）
  service: video-hub         # 进程/日志命名（sidecar 专用）
  venv: backend/.venv        # 虚拟环境相对路径（可选；缺省由装配器探测 runtime 约定）
  python: python             # 解释器（可选；缺省探测 venv 内 python / 系统 python）
  protocol: stdio            # ★ 通讯协议：stdio（默认，按需 spawn）| http（常驻 sidecar）
  port_range: [17800, 17999] # http 模式：DSH 分配的端口段（可选；stdio 不占端口）
  timeout_ms: 120000         # 单次调用超时（可选；缺省 120s，超时强杀）
  rpc:
    channel: dasep.video-hub # 模块业务 RPC channel（前端 createDshRpc().call 用，同 nodejs）
  tools:                     # 本模块暴露给模型的能力（模型通道，见 §6）
    - { id: video-hub.extract, action: extract, approval: false }
frontend:                     # 与 nodejs 模块完全一致
  bundle: frontend/index.ts
  dist: frontend/dist
  entry: index.js
  css: index.css
  framework: react
  component: { kind: builtin }
  workspaces:
    - { id: hub.materials, caption: 素材库,   module: video-hub }
    - { id: hub.jobs,      caption: 采集任务, module: video-hub }
  views:
    - { id: hub.menu, title: 内容素材库, position: left }
presets:
  default: false             # 按需启用（行业可选）
```

### 3.2 字段契约

| 字段 | 类型 | 说明 |
|---|---|---|
| `runtime` | string | `nodejs`（现有装配器处理）\| `python` \| 其他。**非 nodejs 统一走 sidecar 装配器** |
| `entry` / `entryFile` | path | sidecar 进程入口（python 脚本 / 可执行文件） |
| `dist` | path | 运行目录（装配器 spawn 时的 cwd；python 源码 + venv 所在） |
| `service` | string | 进程 / 日志命名（`[sidecar:<service>]`） |
| `venv` / `python` | path/string | 虚拟环境与解释器（缺省自动探测） |
| `protocol` | `stdio`\|`http` | 通讯协议（§5）。**推荐默认 `stdio`（按需 spawn）** |
| `port_range` | [lo,hi] | http 常驻的端口段（DSH 统一分配，避免冲突） |
| `timeout_ms` | int | 单次调用超时（超时强杀子进程，fail-closed） |
| `rpc.channel` | string | 模块业务 RPC 通道（前端经此调 python 能力，复用 `registerModuleChannel` 信封） |
| `tools[]` | list | 暴露给模型的能力（`id` 工具名 / `action` 映射到 sidecar method / `approval` 是否走审批） |

> ⚠️ 迁移：video-hub 现有 `backend.kind: python, entry: backend/main.py, service: video-hub`
> 为旧占位形态，**须改写为 3.1 规范形态**（`runtime: python` + `dist` + `entryFile` + `protocol` + `rpc`）。

---

## 4. 生命周期规范（平台侧：`dasep-module-sidecar-backend` 装配器）

新增 host 插件（`dasep-desktop/host/dasep-module-sidecar-backend.ts`），与 `dasep-module-backend`
对称：读同一 `dasep.modules.yml`，对 `runtime !== 'nodejs'` 的模块装配。要点：

1. **启动策略**
   - `protocol: stdio`（默认）：模块启用时**不常驻** python；仅当一次工具/RPC 调用到来时
     **按需 spawn** 一个 python 子进程（`<venv>/python <entry>`，cwd=`dist`），写入并读取一条
     信封后退出。**任务型能力（如一次视频采集）首选**——资源友好、无端口占用。
   - `protocol: http`：装配器 spawn 常驻 sidecar，分配端口（`port_range` 内），轮询 `/health`
     探活；失联重连/重启。适合有状态、长驻服务。
2. **进程管理**：spawn 参数（venv 内 python、entry、cwd=模块 dist、注入 env）；stdin 写信封、
   stdout 读信封（NDJSON）、stderr 接 DSH 日志（前缀 `[sidecar:<service>]`）；`timeout_ms` 超时强杀。
3. **健康检查**：stdio → spawn 成功 + 首个响应即就绪；http → `/health` 返回 200。
4. **清理**：进程关闭 / 模块卸载 / DSH 退出时 kill 本模块全部子进程（统一 disposer，与 nodejs
   disposers map 同构），**防孤儿进程**（含 spawn 出的浏览器子进程）。
5. **并发**：按需 spawn 可设并发上限（如同时 1 个采集任务）；http 常驻内部串行/并发由模块自控。
6. **装配顺序**：sidecar 装配器与 nodejs 装配器同进程、同清单；模块 `rpc.channel` 由 sidecar
   装配器经 `registerModuleChannel` 挂（或代理到 http 端口）。

---

## 5. 进程通讯规范（协议）

### 5.1 信封（复用 DSH RPC 信封，与 `registerModuleChannel` 同构）

- **stdio 模式**：一行一个 JSON（NDJSON over stdio），请求→响应严格对应 rpcId。
  - 请求（DSH → python）：`{"type":"client-request","rpcId":"<uuid>","method":"extract","payload":{"args":{...},"context":{"sessionId":"s1","userId":"u1","tenantId":"local"}}}`
  - 响应（python → DSH）：`{"type":"server-response","rpcId":"<same>","result":{"ok":true,"value":{...}}}`
    或 `{"type":"server-response","rpcId":"<same>","result":{"ok":false,"error":{"code":"...","message":"...","details":{}}}}`
- **http 模式**：POST `/api/`，同信封；`method` 进 body 或 path。
- 类型复用 `dasep-common` 的 `DshToolsRequestEnvelope` / `DshToolsResponseEnvelope`。

### 5.2 method ↔ 能力映射

- 前端经 `createDshRpc().call('<channel>/<ns>/<method>', {args})` → DSH sidecar 装配器 → 映射到
  python 侧 `dispatch(method, args)`。python 侧实现一个**薄入口** `main.py`：
  ```
  read stdin → 解析信封 → method 分发（extract → helper.extract_media）→ 组装响应 → 写 stdout
  ```
- `manifest tools[].action` 与 `rpc` 方法表同源（防漂移）。

### 5.3 上下文透传

DSH 把 `sessionId / userId / departmentId / tenantId` 注入信封 `payload.context`；python 侧可读
（用于审批 / 授权 / 日志）。敏感参数脱敏后进日志。

### 5.4 错误契约

python 抛错 → `{ok:false,error:{code,message}}`；`code` 用 `[xxx]` 语义（与桌面工具一致，
如 `[sandbox_readonly]` / `[unauthorized]` / `[approval_unavailable]`），模型按 code 区分
「没权限 / 已挂起 / 真失败」，不重试不该重试的。

---

## 6. 模型通道规范（与聊天窗口大模型）

1. **工具注册**：python 模块能力经 `manifest backend.tools[]` + `module-approval`
   （`dasep-core/src/approval/module-approval.ts`，第一步已落地）注册为可被模型调用的工具：
   模块 `register({ moduleId, approvalChannel, toolIds, dispatch })`，`dispatch` 内部经 sidecar
   装配器 spawn python 执行并返回 JSON。
2. **通用代理**：模型调 `video-hub.extract` → Host 用 `registry.dispatchForTool(toolId, input)`
   定位模块（**Host 不具体认识能力**）→ 派发到模块 `dispatch` → python 执行 → 返回裁决/结果。
3. **审批通道**：`approval: true` 的工具（写类 / 落库 / 发布 / 敏感采集）→ 走模块审核通道：
   模块 `dispatch` 建单挂起（复用 `createApprovalTask`）→ 用户裁决 → `publishResult(notice)` 下行 →
   Host `onNotice` 回调模型/执行。纯提取/查询类（`approval: false`）直接 `allow`。审批策略与
   授权由模块自注入（与 dasep-business 同构）。
4. **模型上下文**：python 返回的 JSON 由工具 `render` 成紧凑文本给模型（复用桌面 renderList
   思路：一行一条、`|` 分隔），不把大 JSON 原样塞上下文。
5. **只读 vs 写**：`effect: read | write` 声明；只读工具并发安全、可重试；写工具不许自动重试。

---

## 7. 安全与边界

- **本地沙箱不动**：非 nodejs 能力属业务轴，与 `sandbox-policy` / `permission-matrix` /
  `tool-intent-guard` **完全独立**；操作本地系统/网络仍由本地沙箱管。
- **输入校验**：python 侧对 URL / 命令 / 路径做白名单与净化（防注入 / 防 path traversal）。
  DSH 不把模型原始参数未校验透传。
- **进程隔离**：每模块独立进程；http 常驻只监听 `127.0.0.1` + DSH 分配的端口段。
- **资源限制**：单次超时（`timeout_ms`）；采集类设并发上限；spawn 失败 / 退出码异常 → fail-closed。
- **内容合规**：提取的视频 / 文案属版权内容，只存摘要，不整文搬运（hot-prompt 口径，见 AGENTS.md）。
- **失败降级**：sidecar 未就绪 / spawn 失败 / 超时 → 明确报错，**不得静默放行或假装成功**。

---

## 8. 落地步骤（建议顺序）

1. **平台层**：新增 `dasep-desktop/host/dasep-module-sidecar-backend.ts`（生命周期 + stdio 通讯 +
   信封 + 清理，§4/§5）；`dasep-core`/`dasep-common` 补 sidecar 契约类型。
2. **manifest 规范落地**：把 `video-hub/plugin.manifest.yml` 改写为 §3.1 形态。
3. **python 侧薄入口**：`video-hub/backend/main.py`（读信封 → dispatch → `helper.extract_media` →
   写信封）；venv 依赖（Playwright/OpenCV/PaddleOCR）落 `backend/.venv`。
4. **模型通道**：`video-hub` 注册工具 + 审批通道（mock），走 module-approval。
5. **装配**：`dasep.modules.yml` 加 `video-hub`；前端产物构建 + 注入。
6. **编译 / 运行验证**：聊天发起采集 → sidecar spawn python → 返回 JSON → 模型消费；审批走通。

---

## 9. 待拍板的关键决策

| # | 决策点 | 推荐 | 备选 | 影响 |
|---|---|---|---|---|
| A | 通讯协议 | **按需 spawn + stdio**（采集链任务型） | 常驻 http sidecar（有状态服务） | 资源 / 端口 / 状态保持 |
| B | 能力审批粒度 | 纯读 `allow`，写/落库走审批（模块自声明 `approval`） | 全部走审批 | 审批流负担 / 安全 |
| C | 工具 schema 来源 | **manifest `tools[]` 声明**（DSH 转 schema） | python 侧提供（复杂参数） | 装配 / 灵活性 |
| D | 端口 | 按需 spawn 无端口；http 用 `port_range` | 固定端口 | 冲突风险 |
| E | video-hub 是否先仅打通采集主链 | **是**（`extract` 一条 + mock 审批） | 全能力齐备 | 见效速度 |

---

## 10. 与既有约定的关系

- **不冲突**：nodejs 装配（`dasep-module-backend`）与前端注入（`build-module-frontends` +
  `module-loader`）不动；本规范只**新增**非 nodejs 分支。
- **承接**：`module-plugin-spec.zh.md` §5 `plugins.python`、§9 `video-hub`（Python sidecar）在此细化。
- **复用**：DSH RPC 信封（dasep-common）、`registerModuleChannel`（dasep-core）、
  `module-approval`（第一步）、`createApprovalTask` / 审批单契约。
- **独立**：本地沙箱轴（操作本地系统/网络）完全独立，已实现，不在此规范范围，不动。
