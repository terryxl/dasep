# @dasep/saas-common

DASEP SaaS API **共享库**。非独立服务，不部署（无端口、无 Dockerfile）。

## 职责

为 `dasep-saas/api/` 下的三个 API 服务（`dasep-connector-hub` / `dasep-desktop-api` / `dasep-console-api`）提供公共依赖：

- DTO 与领域类型（契约）
- 通用工具：http client、request-mac、日志 scope 封装、配置读取
- 跨服务共享的枚举 / 常量 / 错误码

## 边界约定

- 只放**无状态、可复用**的内容。
- 绝不放业务逻辑——业务逻辑留在各 API 服务内部，本包只是它们的公共依赖。
- 各服务通过 `package.json` 的 `workspace:*` 依赖按需引入，构建时打包进各自产物（"选择被打包到哪个服务"即在该服务加依赖）。

## 使用

```json
{
    "dependencies": {
        "@dasep/saas-common": "workspace:*"
    }
}
```

## 目录

- `src/index.ts` —— 包入口与边界说明（随能力扩展，可按 `dto/`、`util/` 等子目录组织）。
