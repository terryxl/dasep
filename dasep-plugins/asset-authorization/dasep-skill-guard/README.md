# dasep-skill-guard

> **Skill 权限护栏**
>
> - 职责分层：L2 资产与授权　目录 `dasep-plugins/asset-authorization/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 14 行、§4 第 14 项、§6 依赖图

## 职责

把 Skill 里声明的 allow_tools 真正变成运行时的工具过滤器，并对写类操作强制审核

## 功能清单

- 声明解析：读 allow_tools，编译为工具过滤器
- 白名单落地：在 Agent scope 内施加工具限制，必须用 scoped 上下文
- 越权拦截：未声明工具 → 拒绝 + 审计
- 写入类强制审核：写类工具（POST/PUT/DELETE、单据增改、数据删除、导出）→ 强制审核策略 = approve，Skill 不可自行关闭（C-5）
- 只读可关：查询类允许配置化免审
- 凭证隔离：源码出现疑似密钥 → 拦截，改走 credentialRef
- 第三方 Skill 权限取交集：市场安装权限 = 声明 ∩ 租户授权，租户侧二次确认
- 子智能体传播：过滤器随 scope 继承，子级不可剥离

## 落地状态（2026-10）：接缝已迁移，判定逻辑待实现

拦截接缝已从 dasep 自有钩子迁移到 **DSH 原生 `tools/pre-execute` 瀑布**（工具调用前，
`next()` 语义：`return next()` 放行 / 返回 `{ kind:'deny', reason }` fail-closed 拒绝）：

- **已迁移**：`sections/guards.ts` 挂 `ctx.on('tools/pre-execute', (exec, next) => …)`，
  监听器签名与 `next()`/`deny` 骨架就位，`exec.name` 即被调工具名；
- **待实现（授权判定）**：从 `exec` 区分 skill / connector → `ctx.dasepRbac.canUse(kind, name)`
  ——单机（未装配 rbac）放行；清单未就绪 / 未授权 → `{ kind:'deny', reason }`（fail-closed）。
  当前临时放行（实现前不拦截，此临时态非最终行为）。
- 判定归 `dasep-rbac`（`ctx.dasepRbac`），本插件**只做执行点**，不做授权决策。
- 文件：`src/index.ts`（装配骨架，`apply` 调 `installSkillGuard`）+ `src/sections/guards.ts`
  （接缝订阅；判定 TODO）+ `src/sections/config.ts`（`SkillGuardConfig` 契约，§3.1.1）。

> 与 `agent/pre-step`（input-gate）职责边界见 [dsh-capability.zh.md §4.5b](../../../docs/dasep/dsh-capability.zh.md)。

## 在输入/权限分层中的位置

本插件是**权限硬拦截面**（最终防线，fail-closed）。目标接缝 = **DSH 原生 `tools/pre-execute` 瀑布**
（工具调用前，`next()` 语义：未授权 → **不调 `next()`** 短路拒绝该次工具调用、模型收到拒绝结果；有权 → `next()`）：

- **接缝已迁移**：`sections/guards.ts` 现挂 `tools/pre-execute` 瀑布（监听器签名 + `next()`/`deny` 骨架就位），
  授权判定逻辑待实现（当前临时放行）——判定补齐后即为 fail-closed（见 [dsh-capability.zh.md §4.5b](../../../docs/dasep/dsh-capability.zh.md)）；
- 无论从聊天窗口、外部渠道（channel）还是程序调用，工具调用都兜底强制拦；
- 与 **guardrail 的输入侧预检**互补：用户输入框一打 `@skill`，预检可提前提示"无授权"（体验更早）；
  本插件在真实工具调用前仍兜底硬拦一遍（边界不松、不静默放行）；
- 与 **`agent/pre-step`（input-gate）的职责边界**：权限只在此（工具层）评估，不做命令解析 / 注入；
  命令拦截 / 注入在 `agent/pre-step`，不在此评估权限。两瀑布互不干扰（详见 §4.5b）；
- 聊天窗口命令触发本身（`/ @ #`）由**输入触发适配器**处理（见 [command.zh.md §3](../../../docs/dasep/command.zh.md)），
  本插件不参与命令解析，只对 skill/连接器的真实调用做授权强制。

## 内核扩展点

工具过滤器、工具守卫、审核策略注入

## 数据所有权

tool_allowlist（类别 C，可重算）

## 依赖

硬依赖：dasep-rbac、dasep-skill-registry

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不实现审核 UI 与状态机（→ approval）
- 不做内容注入防御（→ guardrail）
- 不做权限判定（→ rbac）
- 不做内容脱敏

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。
