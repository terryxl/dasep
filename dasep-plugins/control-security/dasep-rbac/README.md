# dasep-rbac

> **授权判定 ★**
>
> - 职责分层：L1 管控与安全　目录 `dasep-plugins/control-security/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 8 行、§4 第 8 项、§6 依赖图

## 职责

唯一说了算"这个主体能不能用这个资产"的插件。组织授权的单一裁决点

## 功能清单

- 主体：层级 租户 → 部门 → 用户；角色作为正交标签（见 0.2）
- 客体：统一 AssetRef（3.4），含知识库与模型密钥组
- 授权判定：allow/deny 双向，deny 优先；部门级默认 → 用户级覆盖 → 角色并集
- 可见性裁剪：filterVisible() 在注入 Agent 上下文之前裁剪 —— 无授权用户连提示词都看不到
- 三层前置校验：资产白名单 → 角色权限 → 员工开关，任一不过则不注入
- 高危默认关闭：generic connector、shell/bash、文件写、凭证读 —— 新建授权默认拒绝
- 模型密钥授权：控制用户能否用"公司统一 Key"（个人 Key 始终可用）
- 知识库授权：可授权给部门或某人，检索前前置过滤，部门级向量隔离由此实现
- 临时授权：expiresAt（如借阅 7 天），到期自动回收并通知，到期前预警
- 批量授权：按部门/角色批量下发，可单条覆盖
- 离职一键回收：禁用用户 → 回收全部授权（临时授权自然失效）
- 授权变更审计：发 dasep/grant/* 事件交 dasep-audit
- 策略源可切换：本地档 / 远程档，判定逻辑同一份

## 当前落地（一期：授权清单拉取 + 判定服务）

登录 / 打开系统时 `refreshAuthorizations(ctx)` 主动拉取**当前用户**全部授权资产
（skill / connector / prompt / agent-pack），装配进内存并暴露 `ctx.dasepRbac` 供
`dasep-skill-guard` 消费：

- **数据流（A 类，DB-4 离线兜底）**：云端成功 → `ctx.dasepSecrets.set('dasep.authorizedAssets', dto)`
  （内存权威副本）+ 快照落盘；云端失败 → `snapshot.load()` 读快照写内存（离线降级、显式提示）；
  连快照都没有 → `source:'none'`（fail-closed，判定全拒）。
- **存储口径**：内存直接用现有 `set/get`（`ctx.dasepSecrets`），**不新建 store 类**；
  快照由 `dasep-storage` 的 `AuthorizationSnapshotStore` 提供（宿主注入 `ctx.dasepAuthorizationSnapshot`）。
- **判定（fail-closed）**：`canUse(kind, name)` 按 assetId/name 匹配；agent-pack `includes`
  视同授权其内部资产；`expiresAt` 过期即不可用；`ready()` 为 false 时 `canUse` 一律 false。
- **文件**（结构遵循 [plugin.zh.md §3.1.1](../../../docs/dasep/plugin.zh.md)：`index.ts` 只做装配入口，契约与装配拆分到 `sections/`）：
  - `src/index.ts` —— `name` + `apply`：`onStart` 调 `installRbac`、`onStop` 调 `uninstallRbac`（装配入口，不写业务实现）
  - `src/sections/config.ts` —— `RbacConfig` 契约
  - `src/sections/service.ts` —— `ctx.dasepRbac` 的装配（`installRbac`）/ 卸载（`uninstallRbac`）
  - `src/service/authorization.ts` —— `refreshAuthorizations` / `buildRbacService`（授权拉取编排与判定服务构建）

## 内核扩展点

Agent 前置步骤 waterfall、工具守卫

## 数据所有权

grant、subject、resource（类别 A）

## 依赖

硬依赖：dasep-control-plane、dasep-store-sql

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不存凭证（→ vault）
- 不做审批流（授权 ≠ 审核，L-7）
- 不解释业务语义
- 不管商业额度（→ entitlement）

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。
