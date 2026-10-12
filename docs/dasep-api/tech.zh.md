# dasep-desktop API — 技术栈与工程约定

> **文档归属**：`docs/dasep-api/` 为 DASEP **后端 API**（客户安装版专用）的文档目录，对应工程 `dasep-saas/api/dasep-desktop`。
> 技术栈选型与版本已确认，作为该 API 工程初始化的依据。
> 云端 SaaS 内部调用 API（`dasep-saas/api/saas`，基于 RuoYi）见 `docs/dasep/SAAS-API.zh.md`，两套工程完全独立。

## 1. 定位

`dasep-saas/api/dasep-desktop` 是 DASEP **客户安装版专用后端 API**，独立于云端 SaaS：
- 服务对象：桌面客户端（客户安装版）调用
- 与 `dasep-saas/api/saas`（我方云端 SaaS 内部调用）**完全独立**，互不依赖、互不混用

## 2. 技术栈（已确认）

| 层 | 选型 | 版本线 | 说明 |
|---|---|---|---|
| 框架 | **NestJS** | **12 稳定小版本**（core / common / platform-fastify / microservices `12.0.x`，对齐 `pet/backend` 参考的 `^12.0.3`；⚠️ 避开 `12.1.x`，见 §6） | 最新 major 的稳定线 |
| TS 类型 | `@types/node` | `^22` | 与 dasep-common 等模块统一，不随意改动 |
| HTTP 适配器 | **Fastify** | **5**（`@nestjs/platform-fastify` 12 内置） | 替换默认 Express |
| 微服务 | `@nestjs/microservices` | 12 | **预留**微服务能力（暂不启用） |
| ORM | **Prisma** | **7**（`@prisma/client` `7.10.0`；CLI 走 7 稳定线，勿用 8 rc） | |
| 数据库 | **MySQL 8.0** | 8.0 | `datasource provider = "mysql"`，字符集 **utf8mb4** |
| 参数校验 | **Zod** | **4**（`4.6.5`） | 运行时校验 + TS 类型自动推导 |
| 日志 | **pino** | 10（`10.3.1`） | Fastify 原生适配 logger |
| 鉴权 | **jose** | 6（`6.2.12`） | JWT（sign / verify） |
| 接口文档 | `@nestjs/swagger` | 12（`12.0.2`） | OpenAPI 生成 |

## 3. 本地数据库

| 项 | 值 |
|---|---|
| 数据库名 | `dasep`（本地 MySQL，**专用库**） |
| 账号 | `root` |
| 密码 | `AIAgent` |
| 连接串 | `mysql://root:AIAgent@localhost:3306/dasep`（`DATABASE_URL`） |

> ⚠️ 备注：最初按 `pet` 库配置，但 `pet` 已被另一套既有应用占用（含 50+ 张业务表，`pet/breed/dietitian/recipe/dish/essay/shop_list/system_user` 等）。为避免污染/误删既有数据，dasep-desktop **改用独立 `dasep` 库**。首次建表：`pnpm --filter @dasep/dasep-desktop-api exec prisma migrate dev --name init`（已在干净 `dasep` 库执行过，迁移文件位于 `prisma/migrations/`）。

## 4. 工程与管理

- **统一 pnpm workspace 管理**：`dasep-saas/api/dasep-desktop` 作为 workspace 包纳入根 `pnpm-workspace.yaml`；依赖统一在仓库根 `pnpm install`。
- **编译脚本**：在项目根目录 `package.json` 配置 `build:dasep-desktop`（`pnpm --filter @dasep/dasep-desktop-api build` → `tsc -p tsconfig.json`），并纳入顶层 `build` 链。
- **模块目录**（已在 `src/` 下，按能力划分）：
  `ai-capability` / `asset` / `connectors` / `execution` / `observability` / `security` / `vector`
  每模块统一 `controllers / dtos / persistence / services` 四层。

## 5. 初始化状态

已完成：
- `package.json`（name=`@dasep/dasep-desktop-api`；scripts：`build`/`start`/`start:dev`/`prisma:generate`/`prisma:migrate`）
- `src/`：`main.ts`（Fastify + pino logger + Swagger /api-docs）、`app.module.ts`、`app.controller.ts`(`/health`)、`app.service.ts`、`prisma.service.ts`（Prisma 7 driver adapter = `@prisma/adapter-mariadb`）
- `prisma/schema.prisma`（MySQL + utf8mb4，占位 model `AppInstance`）+ `.env`（`DATABASE_URL`）+ `prisma.config.ts`（Prisma 7 url 移出 schema）
- `tsconfig.json`（module commonjs，emitDecoratorMetadata）
- 已纳入根 `pnpm-workspace.yaml`（`dasep-saas/api/dasep-desktop`）+ 根 `package.json` `build:dasep-desktop`
- 依赖已安装（`pnpm install`）、`prisma generate` 通过、`prisma migrate dev --name init` 建表成功、`tsc` 编译通过

待办：
- **运行时启动被阻塞（见 §6 根因诊断）**
- `Dockerfile` / `.dockerignore`（对客户端安装版打包）
- 业务 model 按 7 模块逐步补充

## 6. 运行时启动阻塞 — 根因诊断（2026-09-29）

**现象**：`node dist/main.js` 启动卡死（进程存活、无输出、端口未监听）。工程配置、依赖、编译、建库均正常，仅运行时加载阻塞。

**分层二分定位（已用 clean 布局 + 多 Node 验证）**：

| 验证对象 | Node 22.14 | Node 26.8 | 沙箱 Node 22.23 | 结论 |
|---|---|---|---|---|
| `rxjs` / `reflect-metadata` / `file-type` / `fastify`（单独） | ✅ | ✅ | — | 基础包正常 |
| `@nestjs/common@12.0.3` + `@nestjs/core@12.0.3`（主入口 require） | — | ✅ | — | 主入口可加载 |
| `@nestjs/platform-fastify@12.x` | ❌ 卡 | ❌ 卡 | ❌ 卡 | **死锁** |
| `@nestjs/platform-express@12.0.3` | ❌ | ❌ | ❌ | **死锁** |
| `@nestjs/common` `10.4.22` / `11.2.6`（CJS 包） | — | ❌ 卡 | — | **死锁**（`load-esm`） |

**根因**：
1. **NestJS 12（ESM-first，`type: module`）**：`common`/`core` 主入口可加载，但**任何 platform 适配器（fastify/express）都死在 `@nestjs/core/internal`**（其 `optional-require` / `load-adapter` 动态加载逻辑在 Node 的同步 require-ESM 下死锁）。
2. **NestJS 11/10（CJS 包）**：死在 `@nestjs/common` 新依赖 **`load-esm`**（CJS 同步 require 中动态 `import()` ESM → 死锁）。
3. `file-type` / `fastify` 等单独均可加载 → **指向 NestJS 11/12 新版打包/加载逻辑与本机 Node（22/26）的兼容性死锁，非工程配置错误**。

**影响**：任何 NestJS 版本的 platform 适配器在本机当前 Node 均无法加载 → 服务无法启动。

**下一步（待决策）**：
- A. **换 Node 运行时**：用 nvm 安装不同大版本（如 Node 24 / Node 20 LTS）复测 NestJS 12 加载（推荐先试）。
- B. **等 NestJS 上游修复** `@nestjs/core/internal` / `load-esm` 已知加载问题，或查官方 issue。
- C. 继续深挖 `core/internal` 具体死锁模块，尝试 workaround（覆盖 `optional-require` 加载 / 禁用 require-ESM 等）。
