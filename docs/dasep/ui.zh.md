# UI 上抛统一通道（dasep → 桌面 UI）

## 1. 定位

所有需要"往 UI 抛"的数据——**命令拦截结果**（如 `/preference` 的"已添加偏好：中文"）、
**待审数据**、**审批结果**、**平台通知**，以及未来更多——统一成一个报文
`UiMessageDto`（`dasep-common/src/ui/message.ts`）、经一条通道 `ctx.dasepUi.push(dto)`
（`UiMessageBridge`）发出。UI 侧（自研 React，`dasep-desktop`）按 `kind` 渲染、按
`channel` 定位展示位置。

## 2. 核心设计

- **kind = 点分业务域**（如 `command.preference` / `approval.pending` / `approval.result` /
  `notify.platform`），**不再设单独 type**（kind 已表达域 + 子类；与 ws 下行 type 统一）。
- **channel 控展示位**：`chat`（聊天窗口系统/命令消息气泡）/ `notification`（通知中心）/
  `inbox`（待办收件箱）/ `system`（系统状态）。
- **UI 与模型回复链路解耦**：命令拦截结果**不走模型回复链路**（DSH 的 assistant 消息带模型
  `source`，dasep 伪造 = 违反"不改 DSH"铁律）。经 `ctx.dasepUi` 独立上抛，UI 渲染成
  "系统/命令消息"气泡——同聊天窗口，但来源不同、样式可区分。

## 3. 报文（`UiMessageDto`）

```ts
interface UiMessageDto {
  kind: string        // 点分业务域：command.preference / approval.pending / notify.platform ...
  level?: 'info' | 'success' | 'warn' | 'error'
  title?: string      // 可选标题（如"会员即将到期"）
  message?: string    // 展示文本（如"已添加偏好：中文"）
  data?: unknown      // 结构化 payload（待审列表 / 通知详情，结构由具体 kind 约束）
  channel?: 'chat' | 'notification' | 'inbox' | 'system'  // 展示位（可选，默认按 kind 映射）
  ts?: number         // 事件时间
}
```

`UI_KIND`（已知 kind 常量）、`UI_CHANNELS`、`UiLevel`、`UiMessageBridge`、
`UI_MESSAGE_EVENT`（`dasep/ui/message`）都在 `dasep-common`。

## 4. 桥与装配

`ctx.dasepUi: UiMessageBridge` 由宿主装配（`host/bootstrap.ts`，总是装配，单机也需要）：
`UiMessageBus`（`dasep-core/src/ui/UiMessageBus.ts`）——`push` 发进程内事件
`UI_MESSAGE_EVENT` + **真实 UI 传输**（本地 UI ws server）。

**本地 UI ws server**（`dasep-core/src/ws/UIWsServer.ts`，host 装配，**不进 ctx**）：
与云端 ws 的 `WsClient` 完全独立（方向相反 / localhost 环回 / host 级生命周期，随进程启停、
不随登录登出）。**端口稳定性**：首选 `ui.localWsPort`（默认 3188），**被占用自动顺延探测**
（递增 +1024 内）；`port:0` 由系统分配（`boundPort` 取实际，壳启动时拿实际端口注入 UI）。
host 建 `UIWsServer` 后把 `broadcast` 接到 `UiMessageBus` 的 `transport`：

```ts
// host/bootstrap.ts
const uiServer = new UIWsServer({ port })        // 端口读 ui.localWsPort，缺省 DEFAULT_UI_WS_PORT
await uiServer.start()                            // 被占用自动顺延；启动失败 → 降级（回落进程内事件）
ctx.dasepUi = new UiMessageBus((ev, dto) => ctx.emit(ev, dto), dto => uiServer.broadcast(dto))
// result.dasepUiServer = uiServer（宿主登记，进程退出时 close；壳拿 boundPort 供 UI 连接）
```

`bootstrapDasepContext` 提供 `uiWs` 选项（默认 true；测试 / 无 UI 场景传 false）。

## 5. 消费接线（发侧，已完成）

| 来源 | 接线位置 | 上抛 |
|---|---|---|
| action 命令（/preference 等） | `dasep-input-gate/src/sections/commands.ts`（agent/pre-step 命中 action 短路处） | `kind:'command.<name>'`，`channel:'chat'`，level 按命令成败 |
| 待审数据下行 | `dasep-approval/src/sections/ws-inbound.ts` | `kind:'approval.pending'`，`channel:'inbox'` |
| 审批结果下行 | `dasep-approval/src/sections/ws-inbound.ts` | `kind:'approval.result'`，`channel:'notification'` |
| 平台通知下行 | `dasep-notify/src/sections/ws-inbound.ts` | `kind:'notify.platform'`，`channel:'notification'` |
| 未知 type 下行兜底 | `dasep-notify/src/sections/ws-inbound.ts` | `channel:'system'`，notify 统一收口 |
| 网络状态（断网 / 联网） | `host/bootstrap.ts`（网络装配，订阅 `ctx.dasepNetwork` change） | `kind:'network.offline' / 'network.online'`，`channel:'system'` |
| 内部 error（分级） | `ErrorReporter`（logger `onError` 收口，见 `error-report.zh.md`） | `kind:'system.error'`，`channel:'system'`，限频去重 + 脱敏 |

消费方在 `ctx.dasepUi` 未装配时判空跳过（`?.push`），不阻断业务。

## 6. 网络统一检测 → UI 通知

断网 / 联网由 `ctx.dasepNetwork`（`dasep-core/network/NetworkMonitor`，OS 网卡 + 云端探测
聚合判定）单一权威状态驱动；host 装配时订阅状态变化：
- **断网**：`kind:'network.offline'`（`channel:'system'`）→ 通知"网络已断开，云端请求将暂停"；
  同时 emit `dasep/network/offline` 事件（各模块降级）。
- **联网**：`kind:'network.online'`（`channel:'system'`）→ 通知"网络已恢复，相关服务将自动恢复"；
  同时 emit `dasep/network/online` 事件（各模块订阅自己恢复——如云端 ws 重连）。
- **断网闸门**：`DasepHttpClient` 构造注入 `networkGuard`（登录 / 刷新时挂
  `ctx.dasepNetwork.isOnline`），所有经全局 client 的请求（模型配置 / 遥测 / 授权 / 权限等云端
  API）在离线时**短路不发起**，直接返回"网络离线"；模型调用由 DSH 自身处理（不干预）。

## 7. 待办（UI 接收端，自研 React）

- **UI 接收端**（`dasep-desktop`，自研 React）：经本地 WS 连 `127.0.0.1:<ui.localWsPort>`
  （host 已起 server），订阅 `dasep/ui/message` 下行，按 `kind` 渲染、按 `channel` 定位——
  chat 系统消息气泡 / notification 通知中心 / inbox 待办收件箱。部分子组件可复用 DSH。
- **更多上抛来源**：后续插件新增"往 UI 抛"时，直接 `ctx.dasepUi.push(dto)`，kind 追加到
  `UI_KIND`，业务放对应插件 sections。
- **配置**：`ui.localWsPort`（默认 3188）可配（见 `config.zh.md`）。
