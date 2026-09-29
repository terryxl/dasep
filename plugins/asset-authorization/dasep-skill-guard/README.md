# dasep-skill-guard

> **Skill 权限护栏**
>
> - 职责分层：L2 资产与授权　目录 `plugins/asset-authorization/`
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
