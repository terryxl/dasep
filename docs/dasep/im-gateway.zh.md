# IM 通道层落地设计：微信 / QQ 机器人接入（数字员工真人入口）

> 定位：`digital-employee.zh.md` 的配套文档，回答「聊天时真人如何通过微信/QQ 与数字员工团队交互」。
> 结论先行：**DSH 不具备 IM 接入能力（已核实）**。实现策略按用户定调：**能写出更好的就自写，否则尽量参考
> Hermes Agent 或 OpenClaw**。调研结论：**参考优先级 OpenClaw > Hermes**——OpenClaw 是 **TypeScript + MIT（393k★，2026-10-27 GitHub API 核实）**，
> 渠道/网关架构成熟、零跨语言翻译成本；**QQ Bot 与微信均非官方内置**——QQ 由社区插件提供（如 `@openclaw-china/qqbot`）、微信由外部插件提供（腾讯 iLink 二维码、仅私聊）；
> Hermes（Python + MIT，258k★）的**中国三通道适配器（wecom/weixin/qqbot）源码在 main 的 `plugins/platforms/` 完整可见（2026-10-27 核实）**，但因是 Python 需翻译、且不取 agent loop，
> 故作为**协议/适配器级参照**（企微实现可直接移植 Hermes wecom 源码，而非纯按文档协议自写）。
> 产品形态：dasep 桌面端「连接器」面板新增微信/QQ 连接器，点击弹二维码、扫码即聊、可加入数字员工群聊会话。

---

## 1. 结论（先给判断）

1. **DSH 不是聊天接入平台**：`ctx.webhookRuntime`（`@deepseek-ai/dsh-webhook`）是「受信任外部事件 → 创建新 agent 会话」的单向触发器（唯一正式适配器是 GitHub 评审），无平台适配器、无消息收发、无 IM 会话映射、无身份鉴权；仅进程内 fire-and-forget、无队列/重放/去重、无完成结果。**用户判断成立。**
2. **实现策略（用户已拍板：采用 OpenClaw 这套代码）**：
   - **OpenClaw 为实现基础**（`github.com/openclaw/openclaw`，**MIT + TypeScript，393k★，2026-10-27 核实**）：网关/渠道架构（路由/授权/命令/熔断/机器人循环保护/配对与允许列表强制）成熟且**零跨语言翻译成本**。MIT 允许复制/修改/再分发，义务仅保留版权声明。**注意：QQ Bot 与微信均非官方内置**——QQ Bot 由社区插件提供（推荐 `@openclaw-china/qqbot`，另有 `@sliverp/qqbot` / `@tencent-connect/openclaw-qqbot`），微信由外部插件提供（腾讯 iLink 二维码、仅私聊）；二者以 npm 包独立分发，仓库 main 不含源码，G0 需另行定位。
   - **Hermes 作协议/适配器级补充**：企微 AI Bot 的 WebSocket 协议细节（认证帧/心跳/媒体解密/分块）以 Hermes 官方文档 **+ `plugins/platforms/wecom` 完整源码**为准（OpenClaw 无官方企微插件，但已有社区插件 `@wecom/wecom-openclaw-plugin`）。Hermes 的 wecom/weixin/qqbot 三通道源码在 main 均可见，企微适配器可直接 **Python→TS 移植**，比纯按文档协议自写更省力、更准。
   - **自写仅限 dasep 集成点**：cordis 插件装配、`dasep-team` mailbox / `dasep-approval` / meetingPolicy 对接、仓库 config JSON、凭据入库——这些 OpenClaw/Hermes 都没有，需自写。
3. **翻译边界**（如果走"参考移植"路线）：只取**渠道/网关层**（平台适配器 + 消息路由 + 授权 + 命令），**不取 agent loop**——DSH 就是执行体，网关对接的是 DSH 员工子代理。
4. **通道选型（合规优先）**：
   - **企业微信 WeCom AI Bot**（`wss://openws.work.weixin.qq.com` 官方 WebSocket）——官方合规、私聊+群聊可用、无需公网端点、B2B 天然匹配 → **主通道**。（注：OpenClaw 官方有飞书插件；**企微 OpenClaw 无官方插件但已有社区插件 `@wecom/wecom-openclaw-plugin`（腾讯企微团队）可直接参考，Hermes 则有官方 wecom 源码可移植**。）
   - **QQ 官方 Bot API v2**（q.qq.com 注册，WebSocket 收 + REST 发）——官方合规 → **第二通道**，**OpenClaw 官方插件有现成实现可参考/移植**。
   - **个人微信 Weixin iLink**（`ilinkai.weixin.qq.com` 长轮询）——官方 bot API，但 bot 身份收不到普通微信群事件，仅私信可靠 → 可选，**OpenClaw 外部插件有现成实现**（二维码登录、仅私聊）。
   - 一律不采用非官方协议（wechaty/hook、go-cqhttp/OneBot/NapCat——ToS 灰区）。
5. **官方限制已核实**（§2.6）：企微有 bot 数量上限 + 单 bot 单长连接；QQ 有认证型频控 + 沙箱限制 + 发布审核。产品化必须映射成可感知的配额/提示。
6. **安全铁律延续**：IM = 外部不可信入口——入站只允许「真人发言 / 白名单命令集」，绝不直接映射任意 host RPC；IM 账号必须绑定 dasep 真人账号；命令翻译后仍走既有 owner（`dasep-approval` / `dasep-team` interrupt / meetingPolicy）。

---

## 2. 调研事实

### 2.1 DSH 能力边界（已核实，vendor 0.1.7-rc.2 源码）

| 项 | 事实 | 出处 |
|---|---|---|
| `dsh-webhook` | Host 侧 `ctx.webhookRuntime`：`register(rule)` + `dispatch(delivery)`；唯一内置动作 = 在 Web Workspace 创建普通根会话（`WebhookSessionRequest`） | `vendor/deepseek-harness/packages/webhook/webhook/README.zh.md` |
| 正式适配器 | 仅 GitHub review（`@deepseek-ai/dsh-webhook-github`） | `apps/cli/config/examples/github-review/` |
| 已知限制 | 仅进程内 fire-and-forget；无队列/回放/重试；无内置去重；无完成结果 | webhook README「已知限制与延期工作」 |
| IM 平台 | 无任何 IM 适配器（全仓检索确认） | `vendor/deepseek-harness` 全仓检索 |
| 可复用原语 | session 生产者含 `webhook`/`agent-message`/`team-message`；cordis 插件可开 WebSocket/长轮询 | `packages/session/.../sources.ts` |

### 2.2 Hermes 消息网关（语义参照）

   - 来源：https://hermes-agent.nousresearch.com/docs/zh-Hans/user-guide/messaging （官方文档）
   - **MIT License**（`github.com/NousResearch/hermes-agent`，Python，258k★，main 分支活跃（pushed 2026-10-27））。
   - 架构：常驻 gateway 进程 → 平台适配器 → per-chat Session store → AIAgent；消息流 `_handle_message()` → session key（`agent:main:{platform}:{chat_type}:{chat_id}`）→ 授权 → 斜杠命令 → busy 检查（interrupt/queue/steer）→ agent → 回投。
   - 安全：默认拒绝非白名单；`*_ALLOWED_USERS` / 私信配对码（1h 过期+限频）；管理员/普通用户分层；按平台+范围（私信 vs 群组）配置。
   - 命令集：`/new /retry /undo /stop /approve /deny /bg /btw /steer /status /whoami`——`/approve /deny` 即真人审批。
   - 运维：适配器熔断器（自动暂停/手动恢复）、`/platform` 系列、typing、5min 去重。
   - ⚠️ **源码事实（2026-10-27 复核，原结论已过期）**：早前核查误查 `gateway/platforms/`（该目录仅含 `base.py` / `webhook.py` / `api_server.py` / `msgraph_webhook.py` 四个 HTTP 入站适配）并以 `wecom.py` 文件名探测（实际路径为 `plugins/platforms/wecom/adapter.py`），导致误判。经 GitHub API 复核 `plugins/platforms/` 目录，**wecom / weixin / qqbot 三个目录均在 main 实时存在**（共 27 个平台插件），**中国三通道适配器源码完整可见**。故"Hermes 中国适配器不可见"的旧结论**不成立**——应改为"Hermes 三通道源码可见，但需 Python→TS 翻译、且不取 agent loop"。

### 2.3 OpenClaw（首选参考：TypeScript + MIT + 现成微信/QQ）

   - 来源：https://docs.openclaw.ai/zh-CN/channels 、https://openclaw.im/ 、`github.com/openclaw/openclaw`（GitHub API 核实）
   - **MIT License + TypeScript**，393k stars（约 39 万），main 分支今日（2026-10-27）仍在 push，官方站 openclaw.ai（另有 openclaw.im）。
   - 架构：**hub-and-spoke**——Gateway 控制平面 + 沙箱 agent 运行时；每个渠道经 Gateway 连接；TypeScript 插件 SDK（channel plugin，热重载）；Universal Message Router（跨平台统一路由）。
   - **渠道列表（与我们相关的）**：
     - **QQ Bot** —— **社区插件**（非官方内置）；QQ Bot API；**支持私聊、群聊和富媒体** ✅（推荐 `@openclaw-china/qqbot`，另有 `@sliverp/qqbot` / `@tencent-connect/openclaw-qqbot`）
     - **微信 WeChat** —— 外部插件（仓库外维护）；**腾讯 iLink Bot，二维码登录，仅私聊** ✅
     - **企业微信 WeCom** —— **社区插件** `@wecom/wecom-openclaw-plugin`（腾讯企微团队维护），可作为企微实现参考
     - 飞书 Feishu —— 官方插件；WebSocket 连接 Feishu/Lark 机器人（dasep 生态可顺带参考）
     - 另有 Telegram/Discord/Slack/Signal/WhatsApp/Mattermost/Teams 等 20+ 渠道。
   - **安全机制（与我们的铁律同构）**：私信配对与允许列表**强制**执行；机器人循环保护（防止 bot 互回）；常驻房间环境事件（未提及 agent 的房间聊天成为静默上下文，agent 用 `message` 工具主动发言——对数字员工"群聊不被打扰/主动汇报"语义很有价值）。
   - 会话/状态：canonical state 用 `node:sqlite`；多渠道同时运行、按聊天路由。
   - **G0 源码定位（2026-10-27 复核）**：渠道框架核心 `src/channels/`
     （allowlists / conversation-resolution / draft-streaming / mention-gating / inbound-event / message-access / plugins 装配层），
     配对实现 `src/pairing/`（join-code / pairing-challenge / pairing-store-sqlite / setup-code），
     平台渠道在 `extensions/`（feishu / telegram / whatsapp / discord / signal / slack / msteams / line / matrix 等 40+，
     **不含 qq / wechat / wecom**）——QQ Bot 与微信**非官方内置**，以独立 npm 社区插件分发：QQ 推荐 `@openclaw-china/qqbot`（社区，3.2k★）、备选 `@sliverp/qqbot` / `@tencent-connect/openclaw-qqbot`；微信为外部 iLink 插件（仅私聊）；**企微已有社区插件 `@wecom/wecom-openclaw-plugin`（腾讯企微团队）**。这些插件源码不在仓库 main 内，G0 需另行定位（待查）。

### 2.4 参考价值对比（自写 / OpenClaw / Hermes）

| 维度 | 自写（贴合 dasep） | OpenClaw（首选参考） | Hermes（协议/适配器级补充） |
|---|---|---|---|
| 语言 | TS（dasep 原生） | **TS（零翻译成本）** | Python（需翻译） |
| 微信通道 | 按协议自写 | **外部插件现成**（iLink 二维码/仅私聊） | `weixin` 源码可见（main） |
| QQ 通道 | 按协议自写 | **社区插件现成**（@openclaw-china/qqbot，私聊/群聊/富媒体） | `qqbot` 源码可见（main） |
| 企微通道 | 按协议自写 | 社区插件 `@wecom/wecom-openclaw-plugin` | **`wecom` 源码可移植（Python→TS）**，协议细节最全 |
| 授权/命令/熔断 | 自写 | 现成语义 + 源码 | 现成语义 |
| 与 dasep 集成 | 最优（cordis 插件/mailbox/approval） | 需适配（取渠道层） | 需适配 |
| 许可 | — | MIT | MIT |

→ **路线**：渠道适配器——QQ/微信优先参考 OpenClaw 社区插件（MIT，npm 包）；**企微直接移植 Hermes `plugins/platforms/wecom`（Python→TS，源码完整，比按文档协议自写更准）**；网关框架（路由/授权/命令/熔断）按 OpenClaw Gateway + Hermes 语义自写（dasep 集成点）。

### 2.5 落地架构：`dasep-msg-gateway` 能力插件

```
dasep-plugins/execution-collaboration/dasep-msg-gateway/   ★ 能力插件（Hermes 网关 → TS 的落点）
├─ src/
│   ├─ adapters/                 # 平台适配器（微信/QQ/企微）
│   │   ├─ wecom.ts              #   企微 AI Bot WebSocket：认证/心跳/指数退避/媒体 AES-256-CBC/回复模式流式（自写，协议参考 Hermes 文档）
│   │   ├─ qqbot.ts              #   QQ 官方 v2：WS 收 + REST 发（文本/Markdown）+ intent + 群 @ + STT（参考/移植 OpenClaw 官方插件）
│   │   └─ weixin.ts             #   iLink 长轮询（可选，仅 DM）（参考/移植 OpenClaw 外部插件）
│   ├─ model.ts                  # 统一入站消息：{platform, chatType, chatId, senderId, text, media[], msgId, ts}
│   ├─ identity.ts               # IM 账号 ↔ dasep 真人账号绑定表（配对码/管理员绑定）
│   ├─ policy.ts                 # 白名单（dm/group 双层）+ 管理员分层 + 命令集白名单（参考 OpenClaw pairing/allowlist 强制语义）
│   ├─ routing.ts                # {platform}:{chatType}:{chatId} → 团队 chat/mailbox 映射
│   ├─ commands.ts               # /approve /deny /stop /vote /team /status /help /whoami
│   └─ breaker.ts                # 适配器熔断器 + 机器人循环保护 + 常驻房间环境事件
└─ index.ts                      # cordis 插件：apply(ctx)，registerMessageHandler / registerCommand
```

- **不变量**：网关只做「通道接入 + 身份映射 + 授权 + 路由 + 命令翻译」；**不做业务决策**——`/approve` 调 `dasep-approval`、`/stop` 调 `dasep-team` interrupt、投票调 meetingPolicy，全转发既有 owner。
- 真人 IM 消息 = 团队「真人成员」发言 → `dasep-team` mailbox / 会议 transcript；员工/会议产出 → mailbox → 网关 → 回投 IM。
- 参考移植纪律：从 OpenClaw 移植渠道插件时保留其 MIT 版权声明（产物目录附 `NOTICE`/`LICENSE` 引用）。

### 2.6 官方限制（已核实，写入产品化约束）

| 平台 | 官方限制 | 来源 |
|---|---|---|
| **企业微信 AI Bot** | 单个企业最多 **300 个**智能机器人；单个标准成员最多 **20 个**；不活跃 bot 可停用/删除释放 | open.work.weixin.qq.com docid=21663 |
| 企微 · 长连接 | **每 bot 同一时间仅 1 个有效长连接**（多实例互踢）；同一 bot 同一时间只保持一种接入方式（长连接/URL 回调）；长连接权限需管理员后台开启 | cloud.tencent.com 1759/121473、docid=21657 |
| 企微 · 群机器人推送 | 每群机器人 ≤ 20 条/分钟；文件 5B~20MB | docid=14931 |
| 企微 · 单条消息 | 文本 ≤ 4000 字符（超长分块）；图片 10MB/文件 20MB/语音 2MB/视频 10MB | Hermes wecom 适配器文档 |
| **QQ 单聊 C2C** | 认证 10/qps；未认证 5/qps 且 30/qpm；单关系 20/qpm、每好友每天 ≤1000 条 | bot.q.qq.com send 文档 |
| QQ · 主动消息 | 公域机器人每频道/天主动消息 ≤ 20 条；用户主动对话后 30 天内可发互动召回 | bot.q.qq.com newfeature/six |
| QQ · 沙箱/发布 | 沙箱只收测试频道、免频控，**但私信不支持沙箱**；发布需人工审核（语料 24h） | q.qq.com/wiki/FAQ/robot |

> **产品化映射**：企微 300/20 → 团队构建器显示「可用 bot 配额」；单 bot 单长连接 → 一企业共用一个 bot（串行轮询）还是每团队一 bot（并行吃配额），需决策；QQ 认证差异 → 引导客户认证；沙箱免频控但无私信 → 调试用沙箱频道、私信联调先过审核。

---

## 3. 连接器 UX（dasep 桌面端）

```
连接器面板（dasep-employee frontend / dasep-component 组件）
├─ 微信（企业微信 AI Bot）连接器：未连接 → 「点击连接」→ 弹二维码（服务端向企微申请登录/创建 bot）→
│   企微 App 扫码确认 → 凭据存 DSH 凭据库 → 已连接 → 「加入团队聊天」（选团队 → 真人成员 inbox）
├─ QQ 连接器：同上（q.qq.com 应用凭据 或 扫码），沙盒→发布状态可见
└─ （可选）个人微信连接器：扫码登录 iLink，仅私信，标注群聊限制
```

扫码流程 = OpenClaw（微信二维码登录/WhatsApp QR pairing）与 Hermes `gateway setup` 向导的桌面化：二维码 + 回调确认 + 凭据自动落 DSH（不下发客户端）。

### 3.1 真人四入口 → IM 映射

| 真人入口 | 桌面端 | IM 通道 |
|---|---|---|
| ① 下达/发言 | 聊天室/会议室 UI | 群聊/私信发消息 → 成员 inbox；`/team` |
| ② 审批 | `dasep-approval` 收件箱 | 待审批推送 IM；`/approve` `/deny`（幂等） |
| ③ 投票 | 会议表决 UI | `/vote yes/no` → meetingPolicy 计数 |
| ④ 叫停 | interrupt（仅 Lead/owner） | `/stop`（停当前 turn，不清 inbox） |

### 3.2 安全模型

1. IM = 外部不可信入口：identity + policy 双闸，只允许「真人发言 / 白名单命令」。
2. 命令集白名单：默认 `/help /whoami /status /team /new /approve /deny /vote /stop`。
3. 身份绑定：IM 账号 ↔ dasep 真人账号显式绑定（配对码 / 管理员后台绑定表）；未绑定默认拒绝（OpenClaw 强制语义）。
4. 权限继承：IM 命令不创建新权限面，审批/叫停/投票仍由 dasep RBAC 判定。
5. 审计双记：IM 消息双记（IM 账号 + dasep userId）。
6. 凭据管理：Bot Secret 只存 DSH 凭据库（credentials），绝不下发客户端。

### 3.3 落地结构（模块插件方式，2026-10-27 确定）

按用户定调「完全以模块插件方式注入左侧菜单」，采用本仓库已有的成熟机制：模块 `defineBundle` 的
`ctx.registerView({ position:'left' })` 驱动桌面壳左侧菜单（与 `dasep-employee` / `dasep-automation`
同源）。**左侧菜单 UI 只能落在 `dasep-modules/`**——加载器 `dasep-desktop/vite.config.ts` 硬写死
`MODULES_DIR="dasep-modules"`；`dasep-plugins/` 是 cordis 后端插件，不渲染桌面 UI、碰不到左侧菜单，不能放 UI。

目录归属：
- **UI（助理页）** → `dasep-modules/dasep-im/frontend/`：`registerView(助理,left)` + `registerWorkspace(im.assistant)`
  （微信/QQ 两张卡片 → 点「连接」弹二维码弹层 → 轮询后端状态）。G0 已脚手架并构建通过。
- **后端（适配器 + RPC）** → `dasep-modules/dasep-im/backend/`（nodejs 模块后台，注册 channel `dasep-im`、
  `/api/dasep-im/*`；微信/QQ 适配器 G0 占位，G2 移植 Hermes `plugins/platforms/{weixin,qqbot}` / OpenClaw 社区插件）。
- **共用契约** → `dasep-common/src/im/`（`ImChannelId` / `DASEP_IM_CHANNEL` / `IM_METHODS` / `ImQrPayload` /
  `IM_CHANNELS`，纯类型+常量，浏览器/node 双安全，前后端同源；已挂到 common 的 main 与 ui 双入口）。
- **启用** → 仓库根 `dasep.modules.yml` 加生效项 `- id: dasep.im`（前后端加载器 `resolveModules` / `readEnabledIds`
  都只认该清单，没配则不注入）。

> 原 §4 的 `dasep-msg-gateway/` 独立插件名已废弃，统一归入 `dasep-im` 模块插件；入站消息仍回灌执行协同层的
> `dasep-channel`（「消息从哪来」收口插件），系统其余部分不感知渠道差异。

---

## 4. 分阶段落地

| 阶段 | 范围 | 落点 | 验收 |
|---|---|---|---|
| **G0 基线锁定** | 拉取 OpenClaw（main）+ 定位 QQ Bot 社区插件（`@openclaw-china/qqbot`）与微信外部插件源码；拉取 Hermes `plugins/platforms/` 三通道源码（wecom/weixin/qqbot）与协议细节；固定参考版本 | 仓库快照 + `NOTICE` | 两参考源可读；基线版本固定 |
| **G1 网关框架** | 路由/授权（配对码+白名单+管理员分层）/命令集/熔断/机器人循环保护/去重——自写（参考 OpenClaw + Hermes 语义），含测试 | `dasep-modules/dasep-im/backend/src` + `tests/` | 授权/命令/熔断语义等价；vitest 全绿 |
| **G2 企微主通道** | `wecom.ts`：官方 WS（认证/心跳/指数退避/去重/AES-256-CBC/回复模式流式）——**移植 Hermes `plugins/platforms/wecom`（Python→TS）** | `dasep-modules/dasep-im/backend/src/adapters/wecom.ts` | 私聊+群聊收发通；断线重连；不重复处理 |
| **G3 连接器 UX + 会话映射** | 助理页（扫码即聊 + 加入团队聊天）+ `{platform}:{chatId}` → mailbox 映射 | `dasep-modules/dasep-im/frontend` + `backend/src/routing.ts` | 扫码连接成功；真人 IM 发言进团队聊天/会议；员工回复回投 |
| **G4 命令翻译** | `/approve /deny /vote /stop` 对接 `dasep-approval` / `dasep-team` interrupt / meetingPolicy | `dasep-modules/dasep-im/backend/src/commands.ts` | IM 可完成审批/投票/叫停，权限仍 dasep 侧判定 |
| **G5 QQ 通道** | `qqbot.ts`：官方 v2（WS 收 + REST 发 + intent + 群 @ + STT 兜底）——参考/移植 OpenClaw 官方插件 | `dasep-modules/dasep-im/backend/src/adapters/qqbot.ts` | C2C/群 @ 收发通；语音转写可用 |
| **G6 运维化** | 熔断运营 + `/platform` 等效 + 重启通知 + typing + 审计报表（IM 维度）+ 官方限制映射（配额提示/认证引导） | `dasep-modules/dasep-im/backend/src/breaker.ts` + `frontend` | 故障自动暂停/手动恢复；限制可感知 |
| **G7（可选）个人微信** | `weixin.ts`：iLink 长轮询（仅 DM）——参考/移植 OpenClaw 外部插件 | `dasep-modules/dasep-im/backend/src/adapters/weixin.ts` | DM 收发通；群事件按 iLink 能力如实降级 |

> 插入主线：作为数字员工 **P4 真人参与**扩展（桌面端 + IM 双通道），依赖 P2（dasep-team mailbox）与 P3（approval/会议）先行；G1–G3 可与 F7（会议 UI）并行。

---

## 5. 待确认决策点

1. **参考基线**：OpenClaw main 分支（QQ/微信为社区插件，推荐作 TS 渠道框架主参考）？Hermes `plugins/platforms/wecom` 源码作为企微实现的直接移植来源（Python→TS，已确认 main 可见）？（我默认 OpenClaw 主 + Hermes wecom 源码移植辅）
2. **授权拉取**：是否允许 clone OpenClaw / Hermes 仓库到本地工作区（或仅用 API/网页逐文件取）？——定位 QQ Bot 插件路径、微信外部插件仓库、Hermes 企微协议细节都需要。
3. **企微 bot 拓扑**：一企业共用一个 bot（受单长连接限制，串行轮询所有团队）vs 每团队一 bot（并行，吃 300/20 配额）？
4. **身份绑定**：配对码（用户自助）vs 管理员后台绑定表（企业管控强）？OpenClaw 强制私信配对+允许列表，dasep 可延续该默认。
5. **群聊策略默认**：企微群默认 `open` vs `allowlist`？
6. **个人微信**是否本期纳入（iLink 仅 DM）？

---

## 6. 钩子
- 主设计：`digital-employee.zh.md`（§5 真人参与 / §7 P4）
- 复用：`dasep-approval`（business-approval.zh.md）、`dasep-team`（mailbox/interrupt）、会议 transcript、审计双记
- 参考源：OpenClaw（`github.com/openclaw/openclaw`，MIT，TS；docs.openclaw.ai/zh-CN/channels）、Hermes（`github.com/NousResearch/hermes-agent`，MIT；docs hermes-agent.nousresearch.com/zh-Hans/user-guide/messaging）
- 官方限制：open.work.weixin.qq.com（docid 21663/14931/21657）、cloud.tencent.com 1759/121473、q.qq.com / bot.q.qq.com

---

## 7. S25 落地：dasep-im ↔ 数字员工桥接（已完成）

> 对应 G3（连接器 UX + 会话映射）的落地实现。前提：`dasep-im` 模块 G0/G2 已完成
> （微信 iLink 二维码 / QQ 官方 Bot API v2，README 标注待真机校准），本轮把「外部扫码/凭证连接」
> 接到数字员工：**私聊 → 员工单聊、群聊 → 团队聊天室、员工回复回发外部**。

### 7.1 架构（桥接层放 dasep-core，回发走 outbox 队列）

```
外部用户（微信/QQ）
   │ 扫码/凭证 → dasep-im 适配器长连接
   ▼
dasep-im backend（传输层）          imTransportApi(): send + selfAccountIds
   │ 归一入站消息 → inboundHandler（im 模块 apply 注册）
   ▼
dasep-core im-bridge（路由/装配层）  createImBridge + router 纯函数
   │ ① 回环保护（自己账号 → drop）  ② 无绑定 → 引导文案  ③ 员工 dm  ④ 团队 group
   ▼
dasep-employee backend（能力层）     ctx.dasepEmployeeApi（chatSend / teamChatSend）
   │ chatSend → 员工 DSH 会话回复；teamChatSend → 聊天室落库
   ▼
host dasep-employee-assembly（回复捕获器）  agent/assistant-stream → 按 (session, turn) 聚合 text-delta
   │ 查 dasep_im_reply_route → 写 dasep_im_outbox（pending）
   ▼
employee backend 2s 轮询 outbox → imTransportApi().send → 回发外部用户/群
```

### 7.2 关键决策

| 决策点 | 结论 |
|---|---|
| 桥接层归属 | `dasep-core/src/im-bridge/`（与 rpc/module-channel 同层） |
| 回发机制（方案 A） | 装配层回复捕获器挂 `agent/assistant-stream`（global，与 vendor history.ts 同款），聚合 text-delta → 写 **outbox 持久化队列**（`dasep_im_outbox`），employee 模块 2s 轮询回发（进程崩溃不丢，重启续发） |
| 无绑定消息 | 回引导文案（用户已拍板），不路由不调员工能力（防未授权调用） |
| 外部真人身份 | `dasep_im_user` 自动注册 `user:<uuid>`（ensureUser 幂等），聊天室发言/审计 userId 真源 |
| 会话映射 | `dasep_im_binding`：(channel, external_key) 唯一 → 员工/团队 UUID；upsert 覆盖 |
| 回环保护 | 入站 from/chatId ∈ selfAccountIds（微信 accountId / QQ appId）→ drop（OpenClaw 循环保护语义） |
| 模块互暴露 | 装配器传同一 backendCtx 普通对象：`ctx.dasepImApi` / `ctx.dasepEmployeeApi` / `ctx.dasepImBridgeStore`；桥接装配归 **im 模块 apply**（持有 setInboundHandler；employee 两件套齐备即建，清单顺序无关） |
| 员工回复回发路由 | `dasep_im_reply_route`：chatSend 受理后登记 (session_id → channel/chatType/externalKey)，host 捕获器按 sessionId 查 |
| 装配清单 | `dasep.modules.yml` **新增 `- id: dasep.employee`**（S1–S24 遗留缺口：员工 RPC channel 运行时从未挂载，前端调用会 404） |

### 7.3 绑定 UX（前端）

- 员工卡片「绑定」→ 弹窗 `ImBindingPanel`（targetKind=employee）：微信/QQ 私聊 → 员工；
- 团队详情「IM 绑定」区块（targetKind=team）：QQ 群聊 → 团队聊天室；
- 绑定 = channel + chatType + externalKey（私聊填对端用户 id；群聊填群标识 channel_id）；
- 解绑后外部消息回到引导文案；绑定关系落库、审计 im/bind、im/unbind 双记。

### 7.4 已验证与已知边界

- ✅ 测试 15/15 新增（router 回环/员工 dm/团队 group/无绑定引导/形态不匹配回落 ×7；im-bridge-store 身份注册/绑定 upsert/路由 set-get-clear/outbox 幂等 ×8）；全量 **106/106**。
- ✅ 编译链 common→storage→core→im→employee 全绿；员工/团队前端 build 通过。
- ⚠️ 微信群事件：iLink 仅私聊（IM_CHANNELS 标注）→ group 消息回落引导；群聊绑定仅 QQ 支持。
- ⚠️ 绑定 externalKey 需用户提供（QQ 群 channel_id 可在机器人入群后从群事件获取——当前适配器未上报考入群事件，手动填写；微信对端 openid 需从微信端获取）。
- ⚠️ outbox 回发 2s 轮询（≤2s 延迟）；回复捕获按 turn debounce 500ms（长回复不碎）。
- ⚠️ DSH `agent/disposed` 未处理（会话关闭时 reply_route 保留，sendReply 按 sessionId 找不到即不发）；员工/团队删除时绑定残留（路由层按目标不存在回落引导，不设 FK 级联）。
- ⚠️ 真机校准：iLink / QQ 官方凭据真机联调归 README「待真机校准」清单（本层无真实平台可测）。
