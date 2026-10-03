# WebSocket 生命周期管理

> 客户端与云端（connector-hub 长连接等）之间的 WebSocket 生命周期能力：端点获取 → 建连 → 心跳 → 断线重连 → 状态机。契约在 `dasep-common`，实现在 `dasep-core`，加密接口访问走既有 MAC 链。

## 1. 流程（产品定稿）

```
客户端 ──加密 HTTP API（DasepHttpClient + MAC）──> 云端返回 GetWsEndpointResponseDto
        { wsUrl, token, expiresAt, heartbeatIntervalMs }
        ──用 wsUrl 建立 wss://（握手带 token 鉴权）──> WebSocketLifecycle 管理
          心跳（ping/pong）· 断线指数退避重连 · 状态机派发
```

- 长连接地址**不硬编码**在客户端：云端可换节点、限流、下发短期 token；
- 连接信息与凭据解耦：`token` 为连接专用，与 `access_token` 独立；
- **获取连接信息的 API 属加密范围**（除登录与向量相关外，一律 MAC 加密，见 `dasep-common/http/request-mac.ts`）。

## 2. 分层

| 层 | 定位 | 内容 |
|---|---|---|
| `dasep-common/src/websocket/` | 契约（零第三方依赖，**不 import ws**） | `dtos.ts`（`WsEndpointDto` / `GetWsEndpointRequestDto` / `GetWsEndpointResponseDto`）；`lifecycle.ts`（`WebSocketLifecycleState` 状态机类型、`WebSocketLifecycleEvent` 事件、`WebSocketLifecycle` 接口） |
| `dasep-core/src/ws/` | 实现（依赖 dasep-common + **ws**） | `WebSocketLifecycle.ts`：`WsClient` 实现契约 + `createWsLifecycle` 工厂 |

消费方只依赖 `WebSocketLifecycle` 接口，不感知 `ws`；`ws` 只在 `dasep-core` 引入，公共层保持零依赖。

## 3. 状态机

```
idle ──connect()──> connecting ──open──> open
open ──断开 / 心跳超时──> reconnecting ──指数退避──> connecting ──open──> open
any ──close()──> closed（终态，停止心跳与重连）
```

- `connect()` 幂等（open/connecting/closed 不重复发起）。
- `close()` 进入终态，清心跳与重连定时器。

## 4. 心跳与重连

- **心跳**：`heartbeatIntervalMs`（默认 30s）发 `ping`；`heartbeatTimeoutMs`（默认 10s）内未收到 `pong` → `terminate()` 判死 → 触发重连。
- **重连**：指数退避 `min(baseDelayMs * 2^(attempt-1), maxDelayMs)`（默认 1s→30s）；`maxAttempts` 缺省无限；达上限进入 `closed`。
- 端点可注入**取值函数**（`endpoint: WsEndpointDto | () => Promise<WsEndpointDto>`）——每次建连现取，token 过期可自动刷新重取。

## 5. 端点获取注入与装配（已落地）

**装配点在 `dasep-remote-client`**（与云端 SDK 同处，`installSdks` 一并装配）：

- `src/websocket/ws-endpoint-sdk.ts`：`WsEndpointSdk`——经 `DasepHttpClient` **自动 MAC 加密**取 `PATH_WS_ENDPOINT`（`/api/v1/ws/endpoint`，连接信息属敏感配置，与模型获取同级加密）。
- `src/websocket/install-ws-client.ts`：`installWsClient(ctx)`——**有云端配置（`saas.baseUrl`）且已有 HTTP 客户端时**才装配：
  ```
  createWsLifecycle({ endpoint: () => (await wsEndpointSdk.get()).endpoint, ... })
    → 挂 ctx.dasepWs → connect()（失败不阻断，状态机转 reconnecting/closed）
  ```
  `endpoint` 为**取值函数**——每次建连现取，token 过期 / 断线重连自动重取刷新。
- **单机**：无 `saas.baseUrl` / 无 HTTP 客户端 → 跳过装配 → `ctx.dasepWs` undefined，消费方判空降级（R4）。
- **登出**：`host/logout.ts` 已含 `ctx.dasepWs?.close()`（终态，停心跳与重连）。

## 6. 连接粒度与建立时机（产品定稿）

**粒度：每登录会话 / 设备一条 WS，按 userId 路由。**

- 一条 WS = 一个客户端登录会话（设备粒度）；同一用户可多设备，各设备独立一条。
- 每条 WS 携带 **userId**；云端 WS 管理器维护 `userId → [WS₁, WS₂, …]` 映射，下行按 userId 广播到该员工的所有在线设备。
- 不做全量广播：下行内容按员工隔离（待办 / 审批结果 / 通知只推给对的人），避免数据越权。

**建立时机：**

1. **登录成功立即建连**：登录换 token → 经加密 API 取 `GetWsEndpointResponseDto`（wsUrl / 连接专用 token / 心跳间隔）→ 用 wsUrl 建连、握手带 token 校验登录态 → 云端开始按 userId 下发。
2. **断线无限重连**：走 §4 状态机，指数退避；登录态失效 → 重登后重建。
3. **客户端重启自动建连**：每次启动、登录后即建。

**鉴权与路由**：握手使用**连接专用 token**（与 access_token 独立），云端据此校验登录态并识别 userId；WS 管理器凭映射表精准下行。

## 7. 下行广播（进程内，事件名 = type 全局统一）

ws 收到的**下行**消息（云端 → 客户端）由 remote-client 解析为 `WsInboundEnvelope`（`dasep-common/src/websocket/inbound.ts`，`{ type, data?, ts? }`）后广播，**事件名 = envelope.type 本身**：

| 业务 type（事件名） | 含义 | 消费插件 |
|---|---|---|
| `approval.pending` | 当前员工待审数据下发（增量 / 刷新） | dasep-approval |
| `approval.result` | 待审被审批了的通知（通过 / 驳回） | dasep-approval |
| `notify.platform` | 平台级通知（会员快到期等，通知管理员） | dasep-notify |
| **未知 type** → `dasep/notify/message`（`WS_FALLBACK_EVENT`） | 不在 `WS_KNOWN_INBOUND_TYPES` 清单的类型兜底（不静默丢弃） | dasep-notify |

```ts
// 消费插件（dasep-approval / dasep-notify）apply 里：
ctx.on('approval.pending', (e: WsInboundEnvelope) => { /* 待审数据入本地收件箱 */ })
ctx.on('notify.platform', (e: WsInboundEnvelope) => { /* 平台通知触达管理员 */ })
```

- 三个业务 type + 兜底事件名 + `WS_KNOWN_INBOUND_TYPES` 清单都在 `dasep-common` 契约；**后续新增业务 type 追加到清单即可**（消费插件 ctx.on 按 type 订阅）。
- `parseInbound` 对非法消息（非 JSON / 缺 type）丢弃并记 warn。
- **上行**（客户端 → 云端）本轮**预留不做**（走 HTTP 更稳）。

## 8. 典型消费

- 三方业务系统待审业务推送：`dasep-approval` 订阅 `approval.pending` / `approval.result`（当前占位，见 `dasep-approval/src/sections/ws-inbound.ts`）。
- 平台级通知：`dasep-notify` 订阅 `notify.platform` + 未知兜底 `dasep/notify/message`（当前占位）。
- 服务端（`dasep-saas/api/dasep-connector-hub`）已落地**云端 WS 长连接网关 + 取端点 API 闭环**：
  - **取端点 API**：`GET /api/v1/ws/endpoint`（scope + Bearer access_token，userId 由服务端解析、不信任客户端传参）→ 返回 `{ wsUrl, token, expiresAt, heartbeatIntervalMs }`；
  - **token 签发 / 验签**：`src/ws/ws-token.ts`（HMAC-SHA256，连接专用 token，payload uid/exp/iat）；签名密钥 `WS_TOKEN_SECRET`；
  - **握手鉴权（双通道）**：配置 `WS_TOKEN_SECRET` → 验签（生产形态）；否则回落 `WS_TOKENS` 静态映射（联调）；无效 / 缺 token 一律 `4401`；
  - **连接管理**：`userId → [WS]` 映射，按 userId 下行（`sendToUser` / `broadcastToUsers` / `broadcastAll`），断线清理；
  - 客户端侧 `WsClient` 心跳 / 重连，服务端不做；
  - 取端点 API 鉴权联调用 `WS_ACCESS_TOKENS`（静态映射），生产接云端 token 校验服务。

## 9. 后续扩展

`dasep-core` 定位为宿主核心实现层，后续容纳：进程生命周期管理、长连接、通用服务实现等（进程管理见 PROGRESS「待实现」）。
