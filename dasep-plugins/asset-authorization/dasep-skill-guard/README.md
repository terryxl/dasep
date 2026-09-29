# dasep-skill-guard

> **Skill 权限护栏**
>
> - 职责分层：L2 资产与授权　目录 `dasep-plugins/asset-authorization/`
> - 架构依据：[PLUGIN.zh.md](../../../docs/dasep/PLUGIN.zh.md) §2.6 第 14 行、§4 第 14 项、§6 依赖图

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

## 当前落地（一期：skill / 连接器使用前授权拦截）

在 **skill 每次调用前**（`before_invoke_skill`）与 **连接器每次调用前**
（`before_invoke_connector`，dasep 自有钩子，类型见 `DshHookName`）订阅并查授权，
`ctx.dasepRbac.canUse(kind, name)` **不过则抛错拦截**（fail-closed）：

- **授权放行**：命中授权清单（含 agent-pack includes 展开）→ 不抛；
- **单机放行**：`ctx.dasepRbac` **未装配**（无授权体系，本地档）→ **直接放行**——单机无
  部门/租户/用户、无资源授权，装了 skill 应直接用（只受 allow_tools 约束）；
- **SaaS fail-closed**：未授权 / 清单未就绪（`ready()` false）/ 拿不到名字 → 抛错拦截——
  判定不得只以在线拉取为依据，拿不到清单宁可拒绝（DB-4 显式降级，不静默放行）。
- 判定归 `dasep-rbac`（`ctx.dasepRbac`），本插件**只做执行点**，不做授权决策。
- 文件：`src/index.ts`（`apply` 订阅两个钩子）。

> 注：发射端（hook-router / dasep 运行时）当前尚未实现，钩子注册即就绪——发射端接上即生效。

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
