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

- `src/main.ts` —— 引导入口（默认端口 3001，可用 `PORT` 覆盖）
- `src/app.module.ts` / `app.controller.ts` / `app.service.ts` —— 根模块与健康检查（`GET /health`）
- `src/`（后续按领域展开：定时任务、长连接网关、上行路由等）

## 构建与运行

```bash
pnpm --dir dasep-saas/api/dasep-connector-hub build
pnpm --dir dasep-saas/api/dasep-connector-hub start
```
