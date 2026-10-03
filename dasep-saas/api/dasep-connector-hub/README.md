# @dasep/connector-hub

DASEP **三方业务系统上下行通道**微服务。

## 职责

专门为三方业务系统（OA、ERP、企业微信、钉钉等）提供上下行通道：

- **下行（拉取）**：定时拉取三方系统数据，如定时拉取钉钉待审信息；
- **上行（推送）**：与客户端建立长连接，推送 / 接收数据；
- **审批上行**：用户审批结果的回传上行通道。

## 技术栈

NestJS 12 + Fastify 5 + Zod 4（Node/TS），与 `dasep-desktop-api` 保持一致；共享类型与工具依赖 `@dasep/saas-common`。

## 目录

- `src/main.ts` —— 引导入口（默认端口 3001，可用 `PORT` 覆盖；全局路由前缀 `api/v1` 经 `API_PREFIX` 配置，`/health` 排除在版本前缀外）
- `src/app.module.ts` / `app.controller.ts` / `app.service.ts` —— 根模块与健康检查（`GET /health`）
- `src/ws/` —— **云端 WS 长连接网关 + 取端点 API（已落地）**：`WsHub`（握手 / 鉴权 / 连接管理 / 按 userId 下行）、`ws-authenticator.ts`（鉴权器 + access_token 校验器）、`ws-token.ts`（连接 token 签发 / 验签，HMAC）、`ws-endpoint.controller.ts`（取端点 API）、`ws-endpoint.service.ts`（签发连接信息）、`ws-hub.module.ts`（NestJS 装配，全部配置 env 化）
- `src/scheduler/` —— **通用定时器（已落地）**：`SchedulerService`（编程式注册 interval / cron / timeout，动态增删、错误隔离、可观测）
- `src/`（后续按领域展开：三方拉取、上行路由等）

## 通用定时器（`src/scheduler/`）

基于 `@nestjs/schedule`（`SchedulerRegistry`）封装的编程式调度服务，供三方拉取、hooks 补偿、后台刷新等业务复用（业务按运行时配置动态注册，而非静态 `@Cron` 装饰器）。

```ts
// 注入 SchedulerService 后：
scheduler.register(
    { id: 'dingtalk-pull-pending', type: 'interval', intervalMs: 5 * 60_000 },
    async () => { /* 拉取钉钉待审并下发 */ },
)
scheduler.register({ id: 'daily-refresh', type: 'cron', cron: '0 3 * * *' }, async () => { /* 每日刷新 */ })
scheduler.register({ id: 'one-off-comp', type: 'timeout', timeoutMs: 30_000 }, async () => { /* 一次性补偿 */ })
```

- **类型**：`interval`（固定间隔）、`cron`（cron 表达式，`* * * * * *` 秒-分-时-日-月-周，业务建议至少写分/时）、`timeout`（一次性，触发后自移除）；
- **动态管理**：`register` / `update(id, patch)` / `start(id)` / `stop(id)` / `remove(id)`；
- **错误隔离**：单个任务 handler 抛错不中断调度，记 error 日志并更新状态；
- **可观测**：`list()` 返回每个任务的下次触发 / 上次运行 / 失败原因 / 运行次数。

> 冒烟已验证：interval 周期触发、cron 秒级触发、timeout 一次性自清理、抛错任务持续运行且 `lastError` 可查、`list()` 状态完整。

## 云端 WS 长连接网关（`src/ws/`）

与客户端 `WsClient`（dasep-core，连出去）方向相反：本网关**接进来**（accept → 握手 → 鉴权 → 连接管理 → 下行）。底层同用 `ws` 库（^8.18.0），但**不依赖 dasep-core**，云端服务依赖方向干净（→ saas-common / ws）。

**取端点 API（闭环入口，`GET /api/v1/ws/endpoint`）**：客户端经加密 HTTP（scope + Bearer access_token）换取连接信息 `{ wsUrl, token, expiresAt, heartbeatIntervalMs }`。userId 由服务端解析（不信任客户端传参，防越权）；校验失败回 401。

- **握手**：accept 客户端连接，从 URL query 解析连接专用 token（客户端 `WsClient.buildUrl` 即把 token 放 query）；
- **鉴权（双通道）**：配置了 `WS_TOKEN_SECRET` → **验签**（`verifyWsToken`，生产形态）；否则回落 `WS_TOKENS` 静态映射（联调）。无效 / 缺 token 一律 `4401` 拒绝；
- **建连**：鉴权通过后纳入连接管理（维护 `userId → [WS]` 映射，每设备一条）；
- **下行**：`sendToUser(userId, msg)` / `broadcastToUsers(userIds, msg)` / `broadcastAll(msg)`（平台级通知，谨慎）；
- **清理**：断线 / 异常自动从映射移除；
- 心跳 / 重连是**客户端侧**责任（`WsClient` 已实现），服务端不做。

**环境变量**：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3001` | HTTP 监听端口 |
| `WS_PORT` | `3002` | WS 监听端口 |
| `API_PREFIX` | `api/v1` | 全局路由前缀（含版本号；`/health` 排除） |
| `WS_TOKEN_SECRET` | 自动生成（重启失效） | 连接 token 签名密钥（生产必配）；配置后 WS 握手改为验签 |
| `WS_TOKEN_TTL_MS` | `7200000` | 连接 token 有效期 |
| `WS_HEARTBEAT_MS` | `30000` | 下发的建议心跳间隔 |
| `WS_PUBLIC_URL` | `ws://127.0.0.1:<WS_PORT>/ws` | 对外 WS 地址（如 `wss://ws.dasep.example/ws`） |
| `WS_ACCESS_TOKENS` | 空 | 取端点 API 的 access_token→userId 静态映射 `{ "accessToken": "userId" }`（联调用；生产接 token 校验服务） |
| `WS_TOKENS` | 空 | 静态映射 `{ "token": "userId" }`（仅未配 `WS_TOKEN_SECRET` 时作 WS 握手回落鉴权） |

**冒烟验证**（联调闭环）：`WS_TOKEN_SECRET=… WS_ACCESS_TOKENS='{"at-1":"user-1"}' WS_PUBLIC_URL=ws://127.0.0.1:3002/ws node dist/main.js` 后：① `GET /api/v1/ws/endpoint`（Bearer at-1）→ 200 + 签名 token；② 用该 token 连 `ws://…/ws?token=<token>` → 建连成功；③ 伪造 / 缺 token → 收 `4401`；④ 无 / 错误 Bearer → 401。

## 构建与运行

```bash
pnpm --dir dasep-saas/api/dasep-connector-hub build
pnpm --dir dasep-saas/api/dasep-connector-hub start
```

## 基础安全（可配置，实现收于 `@dasep/saas-common`）

connector-hub 在 `main.ts` 调 `applyBaseSecurity(app)` 统一装配；`loadSecurityOptions()` 从 env 读取。通用安全代码（helmet / CORS / 限流 / 装配）放 `@dasep/saas-common/src/security/`，供所有云端 API 服务复用。

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `CORS_ORIGINS` | 空 | 受信来源白名单（逗号分隔）。**未配置则不开启 CORS**——默认拒绝浏览器跨域（桌面客户端 / 服务端调用不发 Origin，不受影响）；配置后只放行白名单来源并携带凭据 |
| `HELMET_ENABLED` | `true` | 安全响应头（`@fastify/helmet`）：隐藏 `X-Powered-By`、`X-Content-Type-Options`、`Referrer-Policy`、`X-Frame-Options`、`Strict-Transport-Security` 等（CSP 对纯 API 无意义，已关闭） |
| `RATE_LIMIT_ENABLED` | `true` | 按 IP 基础限流（自研中间件，直接回 429 + `X-RateLimit-*` 头，不进 NestJS 异常链） |
| `RATE_LIMIT_MAX` | `100` | 时间窗内单 IP 最大请求数 |
| `RATE_LIMIT_WINDOW_MS` | `60000` | 限流时间窗 |
| `BODY_LIMIT_BYTES` | `1048576` | 请求体大小上限（1 MiB） |

> 说明：`@fastify/rate-limit` 经 NestJS 时其 429 会被 ExceptionsHandler 转成 500，故限流采用自研中间件；`@fastify/cors` / `@fastify/helmet` 正常可用。
