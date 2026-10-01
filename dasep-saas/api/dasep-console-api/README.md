# @dasep/console-api

DASEP **SaaS 管理后台扩展接口**微服务。

## 职责

专门为 SaaS 前端（若依 / ruoyi）提供扩展接口：

- 管理后台页面所需的接口（模型设置、授权、资产、遥测查询、知识库管理等）；
- 通过 OpenAPI / Swagger 导出契约，供若依后端对接，与 Java 侧解耦。

## 技术栈

NestJS 12 + Fastify 5 + Zod 4（Node/TS），与 `dasep-desktop-api` 保持一致；共享类型与工具依赖 `@dasep/saas-common`。

## 目录

- `src/main.ts` —— 引导入口（默认端口 3002，可用 `PORT` 覆盖）
- `src/app.module.ts` / `app.controller.ts` / `app.service.ts` —— 根模块与健康检查（`GET /health`）
- `src/`（后续按领域展开：管理面 controller 等）

## 构建与运行

```bash
pnpm --dir dasep-saas/api/dasep-console-api build
pnpm --dir dasep-saas/api/dasep-console-api start
```
